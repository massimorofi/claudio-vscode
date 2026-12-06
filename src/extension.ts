// Claudio VS Code extension — activation and wiring.
//
// The extension host owns the backend connection (HTTP + SSE) and drives the
// VS Code API from the event stream; the webview renders chat + config and
// sends requests through the bridge.

import * as vscode from 'vscode'
import * as fs from 'fs'
import * as path from 'path'
import { BackendClient } from './backend/client'
import { BackendSupervisor } from './backend/supervisor'
import { ConfigController } from './config/ConfigController'
import { ChatController } from './chat/ChatController'
import { decideApproval, listPendingApprovals } from './chat/approvals'
import { computeInitState, type InitPayload } from './chat/initState'
import { StatusBar } from './status/StatusBar'
import { Bridge } from './bridge/Bridge'
import type { AgentEdit } from './bridge/protocol'
import { readSettings, getToken, setToken, onDidChangeToken } from './settings'
import { LEGACY_AGENT_NAME, readAgentsSettings } from './config/agents'
import type { AgentsSettings } from './config/agents'
import { AgentService } from './connection/AgentService'
import type { ActiveRunResponse } from './shared/types'
import { createSessionForWorkspace, primaryWorkspaceFolder } from './workspace/binding'
import { getActiveSelection } from './workspace/selection'
import { openFile } from './workspace/files'

const VIEW_ID = 'claudio.chat'

let client: BackendClient
let supervisor: BackendSupervisor
let configController: ConfigController
let chatController: ChatController
let bridge: Bridge
let statusBar: StatusBar
let agents: AgentService

// Guards against a second resume firing while one is already in flight (the
// `ready` handshake and a visibility change can both discover the same run).
let resumeInFlight = false
// Last init we sent, so a failed resume can post a corrected payload that keeps
// the fields (approval mode) the webview already relies on.
let lastInitPayload: InitPayload | null = null

function workspaceRoot(): string {
  return primaryWorkspaceFolder()?.uri.fsPath ?? process.cwd()
}

/**
 * Read the effective token (secret with settings fallback) into the shared
 * client. Secret-storage read failures are surfaced instead of silently
 * leaving the client with a stale or empty credential.
 */
async function reloadToken(context: vscode.ExtensionContext): Promise<void> {
  try {
    client.token = await getToken(context)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    void vscode.window.showErrorMessage(
      `Claudio: could not read the backend token — ${msg}`,
    )
  }
}

/**
 * Agent settings with the secret-storage token folded in: a
 * legacy-migrated agent carries only the `claudio.backend.token`
 * fallback, so the stored secret (the recommended place for the token)
 * is applied to its API key before the connection manager uses it.
 */
async function effectiveAgentSettings(
  context: vscode.ExtensionContext,
): Promise<AgentsSettings> {
  const settings = readAgentsSettings()
  if (settings.agents.length === 1 && settings.agents[0].name === LEGACY_AGENT_NAME && !settings.agents[0].apiKey) {
    const secret = await getToken(context).catch(() => '')
    if (secret) settings.agents[0] = { ...settings.agents[0], apiKey: secret }
  }
  return settings
}

/**
 * The selected agent changed (or the first one connected). Rewire every
 * view onto the new agent's client and refresh the chat: sessions
 * belong to an agent, so the previous agent's conversation is not
 * reachable here — the webview clears and the session list now comes
 * from the new agent.
 */
async function onActiveAgentChange(): Promise<void> {
  const active = agents.activeClient
  if (active) {
    client = active
    chatController.setClient(client)
    configController.setClient(client)
  }
  chatController.newSession()
  bridge.post({ type: 'session.cleared' })
  try {
    await startNewSession()
  } catch {
    /* surfaced by the next request */
  }
  await sendInit().catch(() => {})
}

/**
 * Resume a run this host is not watching. Guarded so the `ready` handshake and
 * a visibility re-show can't both try. On failure we post a corrected
 * `running:false` init directly -- re-querying the backend here could loop if
 * the backend itself is the thing that failed.
 */
async function resumeGuarded(runId: string, lastSeq?: number): Promise<void> {
  if (chatController.isStreaming || resumeInFlight) return
  resumeInFlight = true
  try {
    await chatController.resumeRun(runId, lastSeq)
  } catch {
    if (!chatController.isStreaming) {
      bridge.post({
        type: 'init',
        workspace: workspaceRoot(),
        approvalMode: lastInitPayload?.approvalMode ?? 'on_request',
        connected: true,
        running: false,
        runId: null,
        sessionId: chatController.currentSessionId,
        pendingApproval: null,
      })
    }
  } finally {
    resumeInFlight = false
  }
}

/**
 * Build and push the `init` payload, then kick off a resume if one is needed.
 *
 * The init is posted BEFORE the (blocking) resume on purpose: `resumeRun`
 * consumes the whole SSE stream until the run reaches a terminal state, so
 * posting after it would withhold the "running" signal until the run was
 * already over -- exactly the bug where the composer flips back to "Send"
 * while the agent is still working.
 */
async function sendInit(): Promise<void> {
  const payload = await computeInitState({
    isStreaming: chatController.isStreaming,
    currentRunId: chatController.currentRunId,
    currentSessionId: chatController.currentSessionId,
    health: () => supervisor.health(),
    getApprovalMode: async () => {
      const cfg = await configController.get()
      return cfg.config?.agent?.approval_mode ?? 'on_request'
    },
    getActiveRun: (sessionId) =>
      client.get<ActiveRunResponse>(`/sessions/${sessionId}/active_run`),
    listPendingApprovals: () => listPendingApprovals(client),
    workspace: workspaceRoot(),
  })
  lastInitPayload = payload
  bridge.post({
    type: 'init',
    workspace: payload.workspace,
    approvalMode: payload.approvalMode,
    connected: payload.connected,
    running: payload.running,
    runId: payload.runId,
    sessionId: payload.sessionId,
    pendingApproval: payload.pendingApproval,
  })
  if (payload.shouldResume && payload.runId) {
    void resumeGuarded(payload.runId, payload.lastSeq)
  }
}

/**
 * Create a fresh backend session bound to the current folder and select it.
 *
 * The workspace is fixed at session creation, so a new session is the only
 * honest way to point this window at a folder: continuing an existing
 * conversation against a different tree is the confusion the per-session
 * workspace design removes. When workspace binding is disabled we just clear
 * the selection and let the backend use its configured default.
 */
async function startNewSession(): Promise<void> {
  const settings = readSettings()
  if (!settings.bindWorkspace) {
    chatController.newSession()
    return
  }
  const folder = primaryWorkspaceFolder()
  if (!folder) {
    chatController.newSession()
    return
  }
  try {
    const session = await createSessionForWorkspace(client, folder)
    chatController.setSessionId(session.id)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    void vscode.window.showWarningMessage(
      `Claudio: could not create a session for this workspace — ${msg}`,
    )
    chatController.newSession()
  }
}

/**
 * Ensure this window has a session bound to the current folder. Called at
 * activation and after the backend (re)starts; a no-op once a session is
 * already selected, so it never clobbers the conversation in progress.
 */
async function ensureSession(): Promise<void> {
  if (chatController.currentSessionId) return
  await startNewSession()
}

class ClaudioViewProvider implements vscode.WebviewViewProvider {
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly bridgeRef: Bridge,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    const distDir = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [distDir],
    }
    this.bridgeRef.attach(webviewView.webview)
    webviewView.webview.html = this.getHtml(webviewView.webview, distDir)
    // Re-sync the webview every time the pane is re-shown: the run state may
    // have changed while it was hidden, and the `ready`/`init` handshake only
    // fires once at mount.
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) void sendInit()
    })
  }

  private getHtml(webview: vscode.Webview, distDir: vscode.Uri): string {
    const htmlPath = path.join(distDir.fsPath, 'index.html')
    let html: string
    try {
      html = fs.readFileSync(htmlPath, 'utf-8')
    } catch {
      return `<html><body><p style="font-family:sans-serif">Claudio webview not built. Run <code>npm run build</code>.</p></body></html>`
    }
    // The webview serves bundled assets from a subdirectory of the local
    // resource root (…/dist/webview/assets/…). A CSP source that carries a
    // path matches only that exact path, so `script-src …/dist/webview` would
    // block `…/dist/webview/assets/index.js` and leave the page blank. Use the
    // webview's *origin* (cspSource, no path) so every asset under it is
    // allowed, and a <base> so the relative ./assets/… URLs resolve to it.
    const base = webview.asWebviewUri(distDir).toString().replace(/\/+$/, '')
    const cspSource = webview.cspSource
    const csp = [
      "default-src 'none'",
      `img-src data: ${cspSource}`,
      `style-src ${cspSource} 'unsafe-inline'`,
      `script-src ${cspSource}`,
      `font-src ${cspSource} data:`,
    ].join('; ')
    const injected = `<base href="${base}/">\n<meta http-equiv="Content-Security-Policy" content="${csp}">`
    // Insert after the charset meta so the encoding declaration stays first.
    const charset = html.match(/<meta[^>]*charset[^>]*>/i)
    if (charset && charset.index !== undefined) {
      const at = charset.index + charset[0].length
      html = html.slice(0, at) + '\n' + injected + html.slice(at)
    } else if (html.includes('<head>')) {
      html = html.replace('<head>', `<head>\n${injected}`)
    } else {
      html = `<head>\n${injected}</head>\n${html}`
    }
    return html
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const settings = readSettings()
  const token = await getToken(context)

  client = new BackendClient(settings.url, token)
  supervisor = new BackendSupervisor({
    baseUrl: settings.url,
    repoPath: settings.repoPath,
    autoStart: settings.autoStart,
  })
  statusBar = new StatusBar()
  bridge = new Bridge()

  configController = new ConfigController(client)

  chatController = new ChatController(client, workspaceRoot(), 'on_request', {
    onEvent: (ev) => {
      bridge.post({ type: 'chat.event', event: ev })
    },
    onState: (state) => {
      statusBar.update(state, chatController.cost, chatController.contextPercent)
      // Keep the webview's own view of the run in sync, not just the status bar.
      bridge.post({
        type: 'status',
        state,
        costUsd: chatController.cost,
        contextPercent: chatController.contextPercent,
      })
    },
    onSessionRenamed: (sessionId, title) => {
      bridge.post({ type: 'session.renamed', sessionId, title })
    },
  })

  registerBridgeHandlers()
  registerCommands(context)

  // Multi-agent layer: one client per configured agent, only the
  // selected one connected; every view follows the selection.
  agents = new AgentService({
    onState: (st) => bridge.post({ type: 'agents.state', ...st }),
    onActiveAgentChange: () => void onActiveAgentChange(),
  })
  void effectiveAgentSettings(context)
    .then((s) => agents.sync(s))
    .catch(() => {})

  // When the opened folder changes, start a NEW session bound to the new
  // folder rather than re-binding the existing one: the workspace is fixed
  // at session creation, so a different tree means a different session.
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      chatController.setWorkspaceRoot(workspaceRoot())
      void startNewSession().then(() => {
        bridge.post({ type: 'workspace.changed', workspace: workspaceRoot() })
      })
    }),
  )

  // React to extension setting changes (URL / token fallback / auto-start /
  // bind toggle). The token is reloaded on every claudio config change so a
  // change to the `claudio.backend.token` fallback takes effect without a
  // VS Code reload.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudio')) {
        const s = readSettings()
        client.baseUrl = s.url.replace(/\/+$/, '')
        void reloadToken(context)
      }
      if (
        e.affectsConfiguration('claudio.agents') ||
        e.affectsConfiguration('claudio.selectedAgent')
      ) {
        void effectiveAgentSettings(context)
          .then((s) => agents.sync(s))
          .catch(() => {})
      }
    }),
  )

  // Token changed in secret storage (e.g. written by another VS Code
  // window): pick it up without reloading the extension.
  context.subscriptions.push(
    onDidChangeToken(context, () => {
      void reloadToken(context)
      void effectiveAgentSettings(context)
        .then((s) => agents.sync(s))
        .catch(() => {})
    }),
  )

  // Initial session + health check (non-blocking; the UI shows connection state).
  // A fresh install that reaches the backend without a token is prompted to
  // configure one; declining does not start a session with empty credentials.
  void (async () => {
    try {
      await supervisor.ensureRunning()
      const token = await getToken(context)
      if (!token) {
        const choice = await vscode.window.showWarningMessage(
          'Claudio: no backend token is configured. The extension cannot call the backend API until a token is set.',
          'Set Token',
        )
        if (choice !== 'Set Token') return
        await vscode.commands.executeCommand('claudio.setToken')
      }
      await ensureSession()
    } catch {
      // Surfaced on first chat.send / config.get with a concrete error.
    }
  })()

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      VIEW_ID,
      new ClaudioViewProvider(context.extensionUri, bridge),
      {
        webviewOptions: {
          // Without this, hiding the pane destroys the webview and every bit of
          // client-side state (transcript, streaming flag) with it.
          retainContextWhenHidden: true,
        },
      },
    ),
    statusBar,
  )
}

function registerBridgeHandlers(): void {
  bridge.on('ready', async () => {
    await sendInit()
  })

  bridge.on('chat.send', async (msg) => {
    const m = msg as { message: string; files?: string[]; approvalMode?: string }
    await chatController.send(m.message, m.files, m.approvalMode)
    return { ok: true }
  })

  bridge.on('chat.stop', async () => {
    await chatController.stop()
    return { ok: true }
  })

  bridge.on('approval.decide', async (msg) => {
    const m = msg as { approvalId: string; decision: 'approve' | 'deny'; reason?: string }
    const res = await decideApproval(client, m.approvalId, m.decision, m.reason)
    return res
  })

  bridge.on('session.list', async () => {
    return client.get('/sessions')
  })

  bridge.on('session.load', async (msg) => {
    const m = msg as { sessionId: string }
    const messages = await client.get<{ messages: unknown[] }>(
      `/sessions/${m.sessionId}/messages`,
    )
    const session = await client.get<Record<string, unknown>>(`/sessions/${m.sessionId}`)
    // The host must know which session the user is now in, or the next
    // chat.send posts session_id:null and the backend mints a brand-new
    // session instead of continuing this one. A session that already has
    // messages has a real title; an empty one still needs naming from the
    // next message.
    const msgs = messages.messages ?? []
    chatController.setSessionId(m.sessionId, msgs.length > 0)
    return { messages: msgs, session }
  })

  bridge.on('session.select', async (msg) => {
    const m = msg as { sessionId: string | null }
    if (m.sessionId === null) {
      // "New chat": start a fresh session bound to this window's folder
      // rather than leaving the selection empty, which would let the next
      // message bind to the backend default instead of this folder.
      await startNewSession()
    } else {
      // Look up whether the session already has messages: an empty one
      // still carries the "New session" placeholder and should be renamed
      // from the next message. If the lookup fails, assume it is titled —
      // renaming a populated session on a guess is worse than leaving it.
      let hasMessages = true
      try {
        const s = await client.get<{ message_count?: number }>(
          `/sessions/${m.sessionId}`,
        )
        hasMessages = (s?.message_count ?? 0) > 0
      } catch {
        /* keep the conservative default */
      }
      chatController.setSessionId(m.sessionId, hasMessages)
    }
    return { ok: true }
  })

  bridge.on('session.clear', async (msg) => {
    const m = msg as { sessionId: string }
    return client.post(`/sessions/${m.sessionId}/clear`)
  })

  bridge.on('session.compact', async (msg) => {
    const m = msg as { sessionId: string }
    return client.post(`/sessions/${m.sessionId}/compact`)
  })

  bridge.on('config.get', async () => configController.get())

  bridge.on('config.put', async (msg) => {
    const m = msg as { patch: Record<string, unknown> }
    const res = await configController.put(m.patch)
    // Keep the chat controller's approval mode in sync with the saved config.
    const mode = res.config?.agent?.approval_mode
    if (mode) chatController.setApprovalMode(mode)
    return res
  })

  bridge.on('config.validate', async (msg) => {
    const m = msg as { candidate: Record<string, unknown> }
    return configController.validate(m.candidate)
  })

  bridge.on('config.llmTest', async (msg) => {
    const m = msg as { llm: Record<string, unknown> }
    return configController.llmTest(m.llm)
  })

  bridge.on('config.history', async () => configController.history())

  bridge.on('config.restore', async (msg) => {
    const m = msg as { id: number }
    return configController.restore(m.id)
  })

  bridge.on('agents.list', async () => agents.state())

  bridge.on('agents.select', async (msg) => {
    const m = msg as { name: string }
    await agents.selectAgent(m.name)
    return agents.state()
  })

  bridge.on('agents.update', async (msg) => {
    const m = msg as { agents: AgentEdit[] }
    await agents.updateAgents(m.agents)
    return agents.state()
  })

  bridge.on('file.open', async (msg) => {
    const m = msg as { path: string }
    const abs = path.isAbsolute(m.path) ? m.path : path.resolve(workspaceRoot(), m.path)
    await openFile(abs)
    return { ok: true }
  })

  bridge.on('file.pick', async () => {
    const files = await vscode.workspace.findFiles(
      '**/*',
      '**/{node_modules,.git,dist,build,__pycache__,.venv}/**',
      5000,
    )
    const picked = await vscode.window.showQuickPick(
      files.map((f) => ({
        label: vscode.workspace.asRelativePath(f),
        description: f.fsPath,
      })),
      { placeHolder: 'Pick a file to attach as context' },
    )
    if (!picked) return { path: null }
    return { path: picked.label }
  })

  bridge.on('selection.get', async () => getActiveSelection())
}

function registerCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('claudio.openChat', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.claudio')
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`)
    }),

    vscode.commands.registerCommand('claudio.openConfig', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.claudio')
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`)
      bridge.post({ type: 'open.tab', tab: 'config' })
    }),

    vscode.commands.registerCommand('claudio.stopRun', async () => {
      await chatController.stop()
    }),

    vscode.commands.registerCommand('claudio.addSelection', async () => {
      const sel = getActiveSelection()
      if (!sel) {
        void vscode.window.showInformationMessage('Claudio: no selection to add.')
        return
      }
      bridge.post({ type: 'selection.changed', ...sel })
    }),

    vscode.commands.registerCommand('claudio.newSession', async () => {
      chatController.newSession()
      bridge.post({ type: 'session.cleared' })
    }),

    vscode.commands.registerCommand('claudio.setToken', async () => {
      const value = await vscode.window.showInputBox({
        prompt:
          'Enter the bearer token configured on the Claudio backend (its CLAUDIO_API_TOKEN). Leave blank to clear the stored token.',
        password: true,
        ignoreFocusOut: true,
      })
      if (value === undefined) return
      await setToken(context, value)
      // Reread the effective token rather than trusting the entered value:
      // blank input deletes the secret, which restores the
      // `claudio.backend.token` settings fallback if one is configured.
      const effective = await getToken(context)
      client.token = effective
      if (effective) {
        void vscode.window.showInformationMessage(
          value.trim()
            ? 'Claudio: backend token saved.'
            : 'Claudio: token cleared; using the configured fallback token.',
        )
        await ensureSession()
        await sendInit()
      } else {
        void vscode.window.showInformationMessage(
          'Claudio: backend token cleared. Set a token before connecting.',
        )
      }
    }),

    vscode.commands.registerCommand('claudio.startBackend', async () => {
      try {
        await supervisor.ensureRunning()
        await ensureSession()
        void vscode.window.showInformationMessage('Claudio: backend running.')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        void vscode.window.showErrorMessage(`Claudio: ${msg}`)
      }
    }),

    vscode.commands.registerCommand('claudio.stopBackend', async () => {
      try {
        await supervisor.stop()
        void vscode.window.showInformationMessage('Claudio: backend stopped.')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        void vscode.window.showErrorMessage(`Claudio: ${msg}`)
      }
    }),
  )
}

export function deactivate(): void {
  bridge.detach()
}
