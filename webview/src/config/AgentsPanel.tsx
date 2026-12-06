// Agents panel: the configuration tab's multi-agent surface.
//
// Lists every configured Claudio agent (name + address), marks the
// active one, switches the active agent on click (the host persists
// `claudio.selectedAgent` and reconnects), and shows the engine
// identifier reported by the connected agent.
//
// Each row is also editable: the pencil button opens inline fields for
// the agent's name, address and API key, and "Add agent" appends a new
// entry. Saving sends the whole list to the host (`agents.update`),
// which persists it to `claudio.agents` and reconnects — so the backend
// an agent points at can be changed without touching settings.json. A
// blank API key field means "keep the stored key": keys never travel
// back out of the host, so a secret-stored token is not rewritten.

import { useEffect, useState } from 'react'
import { Check, Pencil, Plus, X } from 'lucide-react'
import { bridge } from '../bridge/client'
import type { AgentEdit } from '../../../src/bridge/protocol'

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

/** Inline edit state for one row; `originalName` is null for a new agent. */
interface Draft {
  originalName: string | null
  name: string
  address: string
  apiKey: string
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

/** Same rules the host enforces, so obvious mistakes fail before a round-trip. */
function validate(draft: Draft, agents: AgentSummary[], error: string | null): string | null {
  const name = draft.name.trim()
  const address = draft.address.trim()
  if (!name) return 'Every agent needs a name.'
  if (!address) return `Agent "${name}" needs an address.`
  if (!/^https?:\/\//i.test(address)) {
    return `Agent "${name}" address must start with http:// or https://.`
  }
  if (agents.some((a) => a.name === name && a.name !== draft.originalName)) {
    return `An agent named "${name}" already exists.`
  }
  return error
}

export default function AgentsPanel() {
  const [state, setState] = useState<AgentsState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [switching, setSwitching] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)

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

  const startEdit = (a: AgentSummary) => {
    setError(null)
    setDraft({ originalName: a.name, name: a.name, address: a.address, apiKey: '' })
  }

  const startAdd = () => {
    setError(null)
    setDraft({ originalName: null, name: '', address: '', apiKey: '' })
  }

  const save = async () => {
    if (!state || !draft || saving) return
    const problem = validate(draft, state.agents, null)
    if (problem) {
      setError(problem)
      return
    }
    const name = draft.name.trim()
    const address = draft.address.trim()
    const payload: AgentEdit[] = state.agents.map((a) =>
      draft.originalName !== null && a.name === draft.originalName
        ? { name, address, apiKey: draft.apiKey, originalName: a.name }
        : { name: a.name, address: a.address, originalName: a.name },
    )
    if (draft.originalName === null) {
      payload.push({ name, address, apiKey: draft.apiKey })
    }
    setSaving(true)
    setError(null)
    try {
      const next = await bridge.request<AgentsState>('agents.update', { agents: payload })
      setState(next)
      setDraft(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const engineLabel = !state?.connected
    ? 'Disconnected'
    : state.engine
      ? `Engine: ${state.engine}`
      : 'Engine: unknown'

  const editForm = (d: Draft) => (
    <div
      className="flex flex-col gap-1.5 rounded-lg border p-2"
      style={{ borderColor: 'var(--color-brand)' }}
    >
      <input
        className="input"
        aria-label="Agent name"
        placeholder="Name"
        value={d.name}
        onChange={(e) => setDraft({ ...d, name: e.target.value })}
      />
      <input
        className="input"
        aria-label="Agent address"
        placeholder="http://127.0.0.1:8100"
        value={d.address}
        onChange={(e) => setDraft({ ...d, address: e.target.value })}
      />
      <input
        className="input"
        type="password"
        aria-label="Agent API key"
        placeholder={d.originalName ? 'Leave blank to keep the current key' : 'API key (optional)'}
        value={d.apiKey}
        onChange={(e) => setDraft({ ...d, apiKey: e.target.value })}
      />
      <div className="flex gap-2">
        <button
          type="button"
          data-testid="agent-save"
          onClick={() => void save()}
          disabled={saving}
          className="flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold text-white disabled:opacity-60"
          style={{ background: 'var(--color-brand)' }}
        >
          <Check size={14} /> {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          data-testid="agent-cancel"
          onClick={() => {
            setDraft(null)
            setError(null)
          }}
          className="flex items-center gap-1 rounded-lg border px-2 py-1 text-xs"
          style={{ borderColor: 'var(--border)' }}
        >
          <X size={14} /> Cancel
        </button>
      </div>
    </div>
  )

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
          const editing = draft?.originalName === a.name
          return (
            <li key={a.name} data-testid={`agent-row-${a.name}`}>
              {editing && draft ? (
                editForm(draft)
              ) : (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-pressed={active}
                    disabled={switching !== null || draft !== null}
                    onClick={() => void select(a.name)}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border px-3 py-1.5 text-left text-sm disabled:opacity-60"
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
                  <button
                    type="button"
                    aria-label={`Edit ${a.name}`}
                    disabled={draft !== null}
                    onClick={() => startEdit(a)}
                    className="shrink-0 rounded-lg border p-1.5 text-muted hoverable disabled:opacity-60"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <Pencil size={13} />
                  </button>
                </div>
              )}
            </li>
          )
        })}
        {draft?.originalName === null && <li data-testid="agent-row-new">{editForm(draft)}</li>}
      </ul>
      <button
        type="button"
        data-testid="agent-add"
        onClick={startAdd}
        disabled={draft !== null}
        className="mt-1 flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium disabled:opacity-60"
        style={{ borderColor: 'var(--border)', color: 'var(--color-brand)' }}
      >
        <Plus size={13} /> Add agent
      </button>
      {error && (
        <p role="alert" className="mt-1 text-xs" style={{ color: 'var(--err)' }}>
          {error}
        </p>
      )}
    </section>
  )
}
