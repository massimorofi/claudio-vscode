// Claudio agent list model.
//
// Mirrors how the backend web UI configures multiple agents: a list of
// agents, each with a display name, an address and an API key, plus the
// name of the currently selected agent.
//
// The legacy single-endpoint settings (`claudio.backend.url` and
// `claudio.backend.token`) are migrated into a one-entry agent list when
// no `claudio.agents` list is configured, so readers always see agents.

import * as vscode from 'vscode'

export interface ClaudioAgent {
  /** Display name, unique within the list and used by `selectedAgent`. */
  name: string
  /** Base URL of the agent's backend HTTP API. */
  address: string
  /** API key (bearer token) for this agent. */
  apiKey: string
}

export interface AgentsSettings {
  agents: ClaudioAgent[]
  selectedAgent: string
}

export const DEFAULT_AGENT_ADDRESS = 'http://127.0.0.1:8100'
/** Display name given to the entry produced by legacy migration. */
export const LEGACY_AGENT_NAME = 'Default'

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Normalize a raw `claudio.agents` value into a list of agents. Entries
 * that are not objects, or that lack a name or an address after trimming,
 * are skipped. Missing API keys become empty strings.
 */
export function parseAgents(raw: unknown): ClaudioAgent[] {
  if (!Array.isArray(raw)) return []
  const agents: ClaudioAgent[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const candidate = entry as Record<string, unknown>
    const name = trimmedString(candidate.name)
    const address = trimmedString(candidate.address)
    if (!name || !address) continue
    agents.push({ name, address, apiKey: trimmedString(candidate.apiKey) })
  }
  return agents
}

/**
 * Build the one-entry agent list from the legacy single-endpoint
 * settings: `claudio.backend.url` becomes the address and
 * `claudio.backend.token` the API key.
 */
export function migrateLegacyEndpoint(
  url: unknown,
  token: unknown,
): ClaudioAgent[] {
  const address = trimmedString(url) || DEFAULT_AGENT_ADDRESS
  return [
    { name: LEGACY_AGENT_NAME, address, apiKey: trimmedString(token) },
  ]
}

/**
 * Read the agent configuration from the workspace settings. An explicit
 * `claudio.agents` list wins; when it is absent or empty the legacy
 * single-endpoint settings are migrated into a one-entry list.
 */
export function readAgentsSettings(): AgentsSettings {
  const cfg = vscode.workspace.getConfiguration('claudio')
  const agents = parseAgents(cfg.get<unknown>('agents', []))
  return {
    agents: agents.length > 0
      ? agents
      : migrateLegacyEndpoint(
          cfg.get<string>('backend.url', DEFAULT_AGENT_ADDRESS),
          cfg.get<string>('backend.token', ''),
        ),
    selectedAgent: trimmedString(cfg.get<string>('selectedAgent', '')),
  }
}

/**
 * Persist the agent list to the `claudio.agents` workspace setting
 * (global when no workspace is open). Values are trimmed the same way
 * readers trim them, so what is stored is exactly what readers see.
 */
export async function writeAgentsSettings(agents: ClaudioAgent[]): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('claudio')
  const target = (vscode.ConfigurationTarget as { Workspace?: number } | undefined)
    ?.Workspace
  await cfg.update(
    'agents',
    agents.map((a) => ({
      name: a.name.trim(),
      address: a.address.trim().replace(/\/+$/, ''),
      apiKey: a.apiKey.trim(),
    })),
    target ?? true,
  )
}

/**
 * The currently selected agent: the entry whose name matches
 * `selectedAgent`, falling back to the first agent when nothing (or
 * nothing known) is selected. Returns null only for an empty list.
 */
export function getSelectedAgent(settings: AgentsSettings): ClaudioAgent | null {
  const selected = settings.selectedAgent.trim()
  if (selected) {
    const match = settings.agents.find((a) => a.name === selected)
    if (match) return match
  }
  return settings.agents[0] ?? null
}
