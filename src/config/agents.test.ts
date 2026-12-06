// Agent list model: parsing, selection and legacy single-endpoint
// migration. The vscode module is mocked with a plain settings map, the
// same way settings.test.ts does it.

import { describe, it, expect, vi } from 'vitest'

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  updates: [] as Array<{ key: string; value: unknown; target: unknown }>,
}))

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: (section: string) => ({
      get: (key: string, def?: unknown) => {
        const full = `${section}.${key}`
        return full in state.settings ? state.settings[full] : def
      },
      update: async (key: string, value: unknown, target: unknown) => {
        state.updates.push({ key, value, target })
      },
    }),
  },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
}))

import {
  DEFAULT_AGENT_ADDRESS,
  LEGACY_AGENT_NAME,
  getSelectedAgent,
  migrateLegacyEndpoint,
  parseAgents,
  readAgentsSettings,
  writeAgentsSettings,
} from './agents'

describe('parseAgents', () => {
  it('parses name, address and key for every agent', () => {
    const agents = parseAgents([
      { name: 'Local', address: 'http://127.0.0.1:8100', apiKey: 'k1' },
      { name: 'Remote', address: 'https://box.example:8443', apiKey: 'k2' },
    ])
    expect(agents).toEqual([
      { name: 'Local', address: 'http://127.0.0.1:8100', apiKey: 'k1' },
      { name: 'Remote', address: 'https://box.example:8443', apiKey: 'k2' },
    ])
  })

  it('trims values and defaults a missing key to an empty string', () => {
    const agents = parseAgents([
      { name: '  Local  ', address: ' http://h:1 ', apiKey: '  k  ' },
      { name: 'NoKey', address: 'http://h:2' },
    ])
    expect(agents).toEqual([
      { name: 'Local', address: 'http://h:1', apiKey: 'k' },
      { name: 'NoKey', address: 'http://h:2', apiKey: '' },
    ])
  })

  it('skips malformed entries', () => {
    const agents = parseAgents([
      null,
      'nope',
      42,
      { address: 'http://nameless' },
      { name: 'NoAddress' },
      { name: '  ', address: 'http://blank-name' },
      { name: 'Ok', address: 'http://ok', apiKey: 'k' },
    ])
    expect(agents).toEqual([{ name: 'Ok', address: 'http://ok', apiKey: 'k' }])
  })

  it('returns an empty list for non-array values', () => {
    expect(parseAgents(undefined)).toEqual([])
    expect(parseAgents('http://127.0.0.1:8100')).toEqual([])
    expect(parseAgents({})).toEqual([])
  })
})

describe('readAgentsSettings', () => {
  it('parses a multi-agent workspace configuration', () => {
    state.settings = {
      'claudio.agents': [
        { name: 'Local', address: 'http://127.0.0.1:8100', apiKey: 'local-key' },
        { name: 'Staging', address: 'https://staging.example', apiKey: '' },
        { name: 'Prod', address: 'https://prod.example', apiKey: 'prod-key' },
      ],
      'claudio.selectedAgent': 'Staging',
    }
    const settings = readAgentsSettings()
    expect(settings.agents).toHaveLength(3)
    expect(settings.agents[0]).toEqual({
      name: 'Local',
      address: 'http://127.0.0.1:8100',
      apiKey: 'local-key',
    })
    expect(settings.agents[1]).toEqual({
      name: 'Staging',
      address: 'https://staging.example',
      apiKey: '',
    })
    expect(settings.agents[2]).toEqual({
      name: 'Prod',
      address: 'https://prod.example',
      apiKey: 'prod-key',
    })
    expect(settings.selectedAgent).toBe('Staging')
  })

  it('prefers an explicit agent list over the legacy endpoint settings', () => {
    state.settings = {
      'claudio.agents': [
        { name: 'Local', address: 'http://127.0.0.1:9000', apiKey: 'k' },
      ],
      'claudio.backend.url': 'http://legacy:8100',
      'claudio.backend.token': 'legacy-key',
    }
    const settings = readAgentsSettings()
    expect(settings.agents).toEqual([
      { name: 'Local', address: 'http://127.0.0.1:9000', apiKey: 'k' },
    ])
  })

  it('migrates a legacy single-endpoint configuration into a one-entry list', () => {
    state.settings = {
      'claudio.backend.url': 'http://legacy-box:8100',
      'claudio.backend.token': 'legacy-key',
    }
    const settings = readAgentsSettings()
    expect(settings.agents).toEqual([
      {
        name: LEGACY_AGENT_NAME,
        address: 'http://legacy-box:8100',
        apiKey: 'legacy-key',
      },
    ])
    expect(getSelectedAgent(settings)?.address).toBe('http://legacy-box:8100')
  })

  it('migrates to the default address when nothing is configured', () => {
    state.settings = {}
    const settings = readAgentsSettings()
    expect(settings.agents).toEqual([
      { name: LEGACY_AGENT_NAME, address: DEFAULT_AGENT_ADDRESS, apiKey: '' },
    ])
  })

  it('treats an empty agents list as absent and migrates', () => {
    state.settings = {
      'claudio.agents': [],
      'claudio.backend.url': 'http://legacy-box:8100',
    }
    const settings = readAgentsSettings()
    expect(settings.agents).toHaveLength(1)
    expect(settings.agents[0].address).toBe('http://legacy-box:8100')
  })
})

describe('getSelectedAgent', () => {
  const multi = {
    agents: [
      { name: 'Local', address: 'http://127.0.0.1:8100', apiKey: 'k1' },
      { name: 'Staging', address: 'https://staging.example', apiKey: 'k2' },
    ],
    selectedAgent: 'Staging',
  }

  it('returns the configured agent', () => {
    expect(getSelectedAgent(multi)).toEqual({
      name: 'Staging',
      address: 'https://staging.example',
      apiKey: 'k2',
    })
  })

  it('falls back to the first agent when nothing is selected', () => {
    expect(getSelectedAgent({ ...multi, selectedAgent: '' })?.name).toBe(
      'Local',
    )
  })

  it('falls back to the first agent when the selection is unknown', () => {
    expect(
      getSelectedAgent({ ...multi, selectedAgent: 'Ghost' })?.name,
    ).toBe('Local')
  })

  it('returns null for an empty agent list', () => {
    expect(getSelectedAgent({ agents: [], selectedAgent: '' })).toBeNull()
  })
})

describe('migrateLegacyEndpoint', () => {
  it('builds a one-entry list from url and token', () => {
    expect(migrateLegacyEndpoint('http://box:8100', ' tok ')).toEqual([
      { name: LEGACY_AGENT_NAME, address: 'http://box:8100', apiKey: 'tok' },
    ])
  })

  it('uses the default address for a blank url', () => {
    expect(migrateLegacyEndpoint('', '')[0].address).toBe(
      DEFAULT_AGENT_ADDRESS,
    )
  })
})

describe('writeAgentsSettings', () => {
  it('writes the trimmed list to the workspace setting', async () => {
    state.updates.length = 0
    await writeAgentsSettings([
      { name: ' Local ', address: 'http://h:1//', apiKey: ' k ' },
      { name: 'Remote', address: 'https://r.example', apiKey: '' },
    ])
    expect(state.updates).toEqual([
      {
        key: 'agents',
        value: [
          { name: 'Local', address: 'http://h:1', apiKey: 'k' },
          { name: 'Remote', address: 'https://r.example', apiKey: '' },
        ],
        target: 2, // ConfigurationTarget.Workspace
      },
    ])
  })

  it('round-trips through readAgentsSettings', async () => {
    state.updates.length = 0
    const agents = [
      { name: 'Local', address: 'http://127.0.0.1:9000', apiKey: 'k1' },
    ]
    await writeAgentsSettings(agents)
    state.settings['claudio.agents'] = state.updates[0].value
    expect(readAgentsSettings().agents).toEqual(agents)
  })
})
