import { AgentMcpToolEditorProps, defineWebPlugin, PageProps, PluginMcpTool } from '@librepieces/plugin-sdk/web'
import { ReactNode, useEffect, useMemo, useState } from 'react'
import { mcp, PLUGIN_ID } from './mcp'

function PlugIcon({ className }: { className?: string }) {
    return (
        <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 22v-5" />
            <path d="M9 8V2" />
            <path d="M15 8V2" />
            <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
        </svg>
    )
}

function ConnectionsPage({ api, ui, t }: PageProps) {
    const [servers, setServers] = useState<ServerView[] | null>(null)
    const [projects, setProjects] = useState<Project[]>([])
    const [editing, setEditing] = useState<ServerView | 'new' | null>(null)
    const [error, setError] = useState<string | null>(null)

    const load = () => {
        api.get<ServerView[]>('/servers')
            .then((list) => {
                setServers(list)
                setError(null)
            })
            .catch((failure: unknown) => setError(api.errorMessage(failure) ?? t('Could not load the MCP connections')))
    }

    useEffect(() => {
        load()
        api.get<Project[]>('/projects').then(setProjects).catch(() => setProjects([]))
    }, [])

    const projectName = (id: string | null) => id === null ? t('All projects') : projects.find((project) => project.id === id)?.displayName ?? id

    const remove = (server: ServerView) => {
        if (!window.confirm(t('Delete {name}? Agents that use it stop reaching it.', { name: server.displayName }))) {
            return
        }
        api.delete(`/servers/${server.id}`)
            .then(() => {
                ui.toast.success(t('MCP connection deleted'))
                load()
            })
            .catch((failure: unknown) => ui.toast.error(api.errorMessage(failure) ?? t('Could not delete the MCP connection')))
    }

    if (editing !== null) {
        return (
            <ServerEditor
                api={api}
                ui={ui}
                t={t}
                server={editing === 'new' ? null : editing}
                projects={projects}
                onDone={() => {
                    setEditing(null)
                    load()
                }}
            />
        )
    }

    return (
        <div className="flex flex-col gap-4 p-6 max-w-4xl">
            <div className="flex items-start justify-between gap-4">
                <div>
                    <h1 className="text-xl font-semibold">{t('MCP connections')}</h1>
                    <p className="text-sm text-muted-foreground">{t('Save an MCP server once, choose the operations it enables, then pick it in any agent.')}</p>
                </div>
                <ui.Button onClick={() => setEditing('new')}>{t('New connection')}</ui.Button>
            </div>
            {error !== null && <p className="text-sm text-destructive">{error}</p>}
            {servers === null && error === null && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}
            {servers !== null && servers.length === 0 && (
                <ui.Card>
                    <ui.CardContent className="py-8 text-center text-sm text-muted-foreground">{t('No MCP connections yet.')}</ui.CardContent>
                </ui.Card>
            )}
            {(servers ?? []).map((server) => (
                <ui.Card key={server.id}>
                    <ui.CardHeader>
                        <ui.CardTitle>{server.displayName}</ui.CardTitle>
                        <ui.CardDescription>{server.serverUrl}</ui.CardDescription>
                    </ui.CardHeader>
                    <ui.CardContent className="flex flex-col gap-1 text-sm">
                        <span>{t('Projects')}: {projectName(server.projectId)}</span>
                        <span>{t('Operations enabled')}: {server.enabledTools.length} / {server.discoveredTools.length}</span>
                        <span>{t('Agents using it')}: {server.grantCount}</span>
                        {server.discoveryError !== null && <span className="text-destructive">{t('Last check failed')}: {server.discoveryError}</span>}
                    </ui.CardContent>
                    <ui.CardFooter className="gap-2">
                        <ui.Button variant="outline" size="sm" onClick={() => setEditing(server)}>{t('Edit')}</ui.Button>
                        <ui.Button variant="ghost" size="sm" onClick={() => remove(server)}>{t('Delete')}</ui.Button>
                    </ui.CardFooter>
                </ui.Card>
            ))}
        </div>
    )
}

function ServerEditor({ api, ui, t, server, projects, onDone }: Pick<PageProps, 'api' | 'ui' | 't'> & { server: ServerView | null, projects: Project[], onDone: () => void }) {
    const [current, setCurrent] = useState<ServerView | null>(server)
    const [displayName, setDisplayName] = useState(server?.displayName ?? '')
    const [projectId, setProjectId] = useState<string>(server?.projectId ?? '')
    const [serverUrl, setServerUrl] = useState(server?.serverUrl ?? '')
    const [authKind, setAuthKind] = useState<AuthKind>(server?.auth.kind ?? 'none')
    const [token, setToken] = useState('')
    const [headers, setHeaders] = useState<HeaderRow[]>(initialHeaders({ server }))
    const [enabled, setEnabled] = useState<Set<string>>(new Set(server?.enabledTools ?? []))
    const [grants, setGrants] = useState<GrantView[]>([])
    const [busy, setBusy] = useState(false)

    useEffect(() => {
        if (current !== null) {
            api.get<GrantView[]>(`/servers/${current.id}/grants`).then(setGrants).catch(() => setGrants([]))
        }
    }, [current?.id])

    const authChanged = current === null || authKind !== current.auth.kind || token !== '' || headers.some((row) => row.value !== '')
    const authBody = (): AuthBody | null => {
        if (!authChanged) {
            return null
        }
        if (authKind === 'bearer') {
            return { kind: 'bearer', token }
        }
        if (authKind === 'headers') {
            return { kind: 'headers', headers: Object.fromEntries(headers.filter((row) => row.name.trim() !== '').map((row) => [row.name.trim(), row.value])) }
        }
        return { kind: 'none' }
    }

    const submit = () => {
        setBusy(true)
        const auth = authBody()
        const body = current === null
            ? { displayName, projectId: projectId === '' ? null : projectId, serverUrl, auth: auth ?? { kind: 'none' } }
            : {
                displayName,
                projectId: projectId === '' ? null : projectId,
                serverUrl,
                enabledTools: [...enabled],
                ...(auth === null ? {} : { auth }),
            }
        const request = current === null ? api.post<ServerView>('/servers', body) : api.post<ServerView>(`/servers/${current.id}`, body)
        request
            .then((saved) => {
                setCurrent(saved)
                setEnabled(new Set(saved.enabledTools))
                setToken('')
                setHeaders(initialHeaders({ server: saved }))
                ui.toast.success(saved.discoveryError === null ? t('MCP connection saved') : t('Saved, but the server could not be reached'))
            })
            .catch((failure: unknown) => ui.toast.error(api.errorMessage(failure) ?? t('Could not save the MCP connection')))
            .finally(() => setBusy(false))
    }

    const refresh = () => {
        if (current === null) {
            return
        }
        setBusy(true)
        api.post<ServerView>(`/servers/${current.id}/refresh`)
            .then((saved) => {
                setCurrent(saved)
                ui.toast.success(saved.discoveryError === null ? t('Operations refreshed') : t('The server could not be reached'))
            })
            .catch((failure: unknown) => ui.toast.error(api.errorMessage(failure) ?? t('Could not reach the server')))
            .finally(() => setBusy(false))
    }

    const revoke = (grant: GrantView) => {
        api.delete(`/grants/${grant.id}`)
            .then(() => setGrants(grants.filter((item) => item.id !== grant.id)))
            .catch((failure: unknown) => ui.toast.error(api.errorMessage(failure) ?? t('Could not revoke the access')))
    }

    const tools = current?.discoveredTools ?? []
    const missing = [...enabled].filter((name) => !tools.some((tool) => tool.name === name))

    return (
        <div className="flex flex-col gap-4 p-6 max-w-4xl">
            <div className="flex items-center justify-between gap-4">
                <h1 className="text-xl font-semibold">{current === null ? t('New MCP connection') : current.displayName}</h1>
                <ui.Button variant="outline" onClick={onDone}>{t('Back')}</ui.Button>
            </div>
            <ui.Card>
                <ui.CardContent className="flex flex-col gap-4 pt-6">
                    <Field label={t('Name')} ui={ui}>
                        <ui.Input value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
                    </Field>
                    <Field label={t('Available to')} ui={ui}>
                        <select className={SELECT_CLASS} value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                            <option value="">{t('All projects')}</option>
                            {projects.map((project) => <option key={project.id} value={project.id}>{project.displayName}</option>)}
                        </select>
                    </Field>
                    <Field label={t('Server URL (streamable HTTP)')} ui={ui}>
                        <ui.Input value={serverUrl} placeholder="https://example.com/mcp" onChange={(event) => setServerUrl(event.target.value)} />
                    </Field>
                    <Field label={t('Authentication')} ui={ui}>
                        <select className={SELECT_CLASS} value={authKind} onChange={(event) => setAuthKind(authKindOf({ value: event.target.value }))}>
                            <option value="none">{t('None')}</option>
                            <option value="bearer">{t('Bearer token')}</option>
                            <option value="headers">{t('Headers')}</option>
                        </select>
                    </Field>
                    {authKind === 'bearer' && (
                        <Field label={t('Token')} ui={ui}>
                            <ui.Input type="password" value={token} placeholder={current?.auth.kind === 'bearer' ? t('Leave empty to keep the saved token') : ''} onChange={(event) => setToken(event.target.value)} />
                        </Field>
                    )}
                    {authKind === 'headers' && (
                        <div className="flex flex-col gap-2">
                            {headers.map((row, index) => (
                                <div key={index} className="flex gap-2">
                                    <ui.Input value={row.name} placeholder={t('Header')} onChange={(event) => setHeaders(headers.map((item, at) => at === index ? { ...item, name: event.target.value } : item))} />
                                    <ui.Input type="password" value={row.value} placeholder={current !== null && row.saved ? t('Leave empty to keep') : t('Value')} onChange={(event) => setHeaders(headers.map((item, at) => at === index ? { ...item, value: event.target.value } : item))} />
                                </div>
                            ))}
                            <div>
                                <ui.Button variant="link" size="sm" onClick={() => setHeaders([...headers, { name: '', value: '', saved: false }])}>{t('Add header')}</ui.Button>
                            </div>
                        </div>
                    )}
                    <p className="text-xs text-muted-foreground">{t('Secrets are stored encrypted. A value can also be a secret manager reference, resolved on every call.')}</p>
                </ui.CardContent>
                <ui.CardFooter className="gap-2">
                    <ui.Button loading={busy} disabled={busy || displayName.trim() === '' || serverUrl.trim() === ''} onClick={submit}>{current === null ? t('Create and check') : t('Save')}</ui.Button>
                </ui.CardFooter>
            </ui.Card>

            {current !== null && (
                <ui.Card>
                    <ui.CardHeader>
                        <ui.CardTitle>{t('Operations')}</ui.CardTitle>
                        <ui.CardDescription>{t('Only the enabled operations can be given to agents. New operations start disabled.')}</ui.CardDescription>
                    </ui.CardHeader>
                    <ui.CardContent className="flex flex-col gap-2">
                        {current.discoveryError !== null && <p className="text-sm text-destructive">{current.discoveryError}</p>}
                        {tools.length > 0 && (
                            <div className="flex gap-2">
                                <ui.Button variant="outline" size="sm" onClick={() => setEnabled(new Set(tools.map((tool) => tool.name)))}>{t('Enable all')}</ui.Button>
                                <ui.Button variant="outline" size="sm" onClick={() => setEnabled(new Set())}>{t('Disable all')}</ui.Button>
                            </div>
                        )}
                        <ToolChecklist tools={tools} checked={enabled} onChange={setEnabled} />
                        {missing.length > 0 && <p className="text-xs text-muted-foreground">{t('Enabled but no longer offered by the server')}: {missing.join(', ')}</p>}
                    </ui.CardContent>
                    <ui.CardFooter className="gap-2">
                        <ui.Button disabled={busy} onClick={submit}>{t('Save operations')}</ui.Button>
                        <ui.Button variant="outline" disabled={busy} onClick={refresh}>{t('Check the server again')}</ui.Button>
                    </ui.CardFooter>
                </ui.Card>
            )}

            {current !== null && (
                <ui.Card>
                    <ui.CardHeader>
                        <ui.CardTitle>{t('Agents using it')}</ui.CardTitle>
                        <ui.CardDescription>{t('Each agent tool holds its own access. Revoke one to cut that agent off.')}</ui.CardDescription>
                    </ui.CardHeader>
                    <ui.CardContent className="flex flex-col gap-2 text-sm">
                        {grants.length === 0 && <span className="text-muted-foreground">{t('No agent uses it yet.')}</span>}
                        {grants.map((grant) => (
                            <div key={grant.id} className="flex items-center justify-between gap-2 border rounded-md px-3 py-2">
                                <span>
                                    <span className="font-medium">{grant.toolName}</span>
                                    <span className="text-muted-foreground"> · {grant.projectName ?? grant.projectId} · {grant.allowedTools.length} {t('operations')}{grant.lastUsedAt === null ? '' : ` · ${t('last used')} ${new Date(grant.lastUsedAt).toLocaleString()}`}</span>
                                </span>
                                <ui.Button variant="ghost" size="sm" onClick={() => revoke(grant)}>{t('Revoke')}</ui.Button>
                            </div>
                        ))}
                    </ui.CardContent>
                </ui.Card>
            )}
        </div>
    )
}

function AgentToolEditor({ api, ui, t, projectId, tool, takenToolNames, save, cancel }: AgentMcpToolEditorProps) {
    const [servers, setServers] = useState<AvailableServer[] | null>(null)
    const [serverId, setServerId] = useState<string | null>(null)
    const [toolName, setToolName] = useState('')
    const [allowed, setAllowed] = useState<Set<string>>(new Set())
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const grantId = useMemo(() => tool === null ? null : mcp.grantIdOf({ serverUrl: tool.serverUrl }), [tool])
    const query = projectId === null ? '' : `?projectId=${encodeURIComponent(projectId)}`

    useEffect(() => {
        if (projectId === null) {
            return
        }
        const available = api.get<AvailableServer[]>('/available', { projectId })
        const existing = grantId === null ? Promise.resolve(null) : api.get<GrantDetail>(`/grants/${grantId}`, { projectId })
        Promise.all([available, existing])
            .then(([list, grant]) => {
                setServers(list)
                if (grant !== null) {
                    setServerId(grant.serverId)
                    setToolName(grant.toolName)
                    setAllowed(new Set(grant.allowedTools))
                }
            })
            .catch((failure: unknown) => setError(api.errorMessage(failure) ?? t('Could not load the MCP connections')))
    }, [projectId, grantId])

    const selected = (servers ?? []).find((server) => server.id === serverId) ?? null
    const nameTaken = takenToolNames.includes(toolName)

    const pick = (server: AvailableServer) => {
        setServerId(server.id)
        setAllowed(new Set(server.tools.map((item) => item.name)))
        if (grantId === null) {
            setToolName(uniqueName({ base: slug({ text: server.displayName }), taken: takenToolNames }))
        }
    }

    const submit = () => {
        if (selected === null || projectId === null) {
            return
        }
        setBusy(true)
        const allowedTools = [...allowed].filter((name) => selected.tools.some((item) => item.name === name))
        const request: Promise<PluginMcpTool> = grantId === null
            ? api.post<CreatedGrant>(`/grants${query}`, { serverId: selected.id, toolName, allowedTools })
                .then((created) => ({ toolName, serverUrl: created.serverUrl, auth: { type: 'access_token', accessToken: created.token } }))
            : api.post<UpdatedGrant>(`/grants/${grantId}${query}`, { toolName, allowedTools })
                .then((updated) => ({ toolName, serverUrl: updated.serverUrl, auth: tool?.auth ?? { type: 'none' } }))
        request
            .then(save)
            .catch((failure: unknown) => ui.toast.error(api.errorMessage(failure) ?? t('Could not save the agent access')))
            .finally(() => setBusy(false))
    }

    if (projectId === null) {
        return <p className="text-sm text-muted-foreground">{t('Open the agent inside a project to pick a saved MCP connection.')}</p>
    }

    return (
        <div className="flex flex-col gap-4">
            <div>
                <h2 className="text-lg font-semibold">{t('Saved MCP connection')}</h2>
                <p className="text-sm text-muted-foreground">{t('Pick a connection, then the operations this agent may call.')}</p>
            </div>
            {error !== null && <p className="text-sm text-destructive">{error}</p>}
            {servers === null && error === null && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}
            {servers !== null && servers.length === 0 && <p className="text-sm text-muted-foreground">{t('No MCP connection is available to this project. A platform admin adds them in Platform Admin, MCP connections.')}</p>}
            {servers !== null && servers.length > 0 && (
                <div className="flex flex-col gap-2">
                    {servers.map((server) => (
                        <label key={server.id} className={`flex items-center gap-3 rounded-md border px-3 py-2 ${grantId !== null && server.id !== serverId ? 'opacity-50' : 'cursor-pointer'}`}>
                            <input type="radio" name="mcp-connection" checked={server.id === serverId} disabled={grantId !== null} onChange={() => pick(server)} />
                            <span className="flex-1">
                                <span className="block text-sm font-medium">{server.displayName}</span>
                                <span className="block text-xs text-muted-foreground">{server.tools.length} {t('operations enabled')}</span>
                            </span>
                        </label>
                    ))}
                </div>
            )}
            {selected !== null && (
                <>
                    <div className="flex flex-col gap-1">
                        <ui.Label>{t('Tool name in the agent')}</ui.Label>
                        <ui.Input value={toolName} onChange={(event) => setToolName(event.target.value.replace(/[^A-Za-z0-9_-]/g, '_'))} />
                        {nameTaken && <span className="text-xs text-destructive">{t('Another tool of this agent has that name')}</span>}
                    </div>
                    <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between">
                            <ui.Label>{t('Operations this agent may call')}</ui.Label>
                            <span className="flex gap-1">
                                <ui.Button variant="link" size="sm" onClick={() => setAllowed(new Set(selected.tools.map((item) => item.name)))}>{t('All')}</ui.Button>
                                <ui.Button variant="link" size="sm" onClick={() => setAllowed(new Set())}>{t('None')}</ui.Button>
                            </span>
                        </div>
                        {selected.tools.length === 0 && <span className="text-sm text-muted-foreground">{t('The connection has no enabled operations yet.')}</span>}
                        <ToolChecklist tools={selected.tools} checked={allowed} onChange={setAllowed} />
                    </div>
                </>
            )}
            <div className="flex justify-end gap-2">
                <ui.Button variant="outline" onClick={cancel}>{t('Cancel')}</ui.Button>
                <ui.Button loading={busy} disabled={busy || selected === null || allowed.size === 0 || toolName === '' || nameTaken} onClick={submit}>
                    {grantId === null ? t('Add to agent') : t('Update')}
                </ui.Button>
            </div>
        </div>
    )
}

function ToolChecklist({ tools, checked, onChange }: { tools: ToolView[], checked: Set<string>, onChange: (next: Set<string>) => void }) {
    return (
        <div className="flex flex-col gap-1 max-h-80 overflow-y-auto">
            {tools.map((tool) => (
                <label key={tool.name} className="flex items-start gap-2 rounded-md px-2 py-1 hover:bg-accent cursor-pointer">
                    <input
                        type="checkbox"
                        className="mt-1"
                        checked={checked.has(tool.name)}
                        onChange={(event) => onChange(toggled({ set: checked, name: tool.name, on: event.target.checked }))}
                    />
                    <span>
                        <span className="block text-sm font-mono">{tool.name}</span>
                        {tool.description !== '' && <span className="block text-xs text-muted-foreground line-clamp-2">{tool.description}</span>}
                    </span>
                </label>
            ))}
        </div>
    )
}

function Field({ label, ui, children }: { label: string, ui: PageProps['ui'], children: ReactNode }) {
    return (
        <div className="flex flex-col gap-1">
            <ui.Label>{label}</ui.Label>
            {children}
        </div>
    )
}

function toggled({ set, name, on }: { set: Set<string>, name: string, on: boolean }): Set<string> {
    const next = new Set(set)
    if (on) {
        next.add(name)
    }
    else {
        next.delete(name)
    }
    return next
}

function initialHeaders({ server }: { server: ServerView | null }): HeaderRow[] {
    if (server === null || server.auth.kind !== 'headers' || server.auth.headerNames.length === 0) {
        return [{ name: '', value: '', saved: false }]
    }
    return server.auth.headerNames.map((name) => ({ name, value: '', saved: true }))
}

function authKindOf({ value }: { value: string }): AuthKind {
    return value === 'bearer' || value === 'headers' ? value : 'none'
}

function slug({ text }: { text: string }): string {
    const cleaned = text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)
    return cleaned === '' ? 'mcp' : cleaned
}

function uniqueName({ base, taken }: { base: string, taken: string[] }): string {
    if (!taken.includes(base)) {
        return base
    }
    const free = Array.from({ length: 98 }, (_, index) => `${base}_${index + 2}`).find((candidate) => !taken.includes(candidate))
    return free ?? `${base}_${Date.now()}`
}

const SELECT_CLASS = 'h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs'

export default defineWebPlugin({
    id: PLUGIN_ID,
    pages: [{ path: '', access: 'platform-admin', title: 'MCP connections', component: ConnectionsPage, placement: 'platform-admin' }],
    menu: [{ label: 'MCP connections', path: '', access: 'platform-admin', icon: PlugIcon, placement: 'platform-admin', group: 'integrations' }],
    agentMcpTools: [{
        id: 'saved-connection',
        label: 'Saved MCP connection',
        description: 'A server saved in MCP connections, with the operations you choose for this agent.',
        owns: (tool) => mcp.grantIdOf({ serverUrl: tool.serverUrl }) !== null,
        component: AgentToolEditor,
    }],
})

type AuthKind = 'none' | 'bearer' | 'headers'

type AuthBody =
    | { kind: 'none' }
    | { kind: 'bearer', token: string }
    | { kind: 'headers', headers: Record<string, string> }

type HeaderRow = {
    name: string
    value: string
    saved: boolean
}

type ToolView = {
    name: string
    description: string
}

type ServerView = {
    id: string
    projectId: string | null
    displayName: string
    serverUrl: string
    auth: { kind: AuthKind, headerNames: string[] }
    enabledTools: string[]
    discoveredTools: ToolView[]
    discoveredAt: string | null
    discoveryError: string | null
    grantCount: number
}

type GrantView = {
    id: string
    projectId: string
    projectName: string | null
    toolName: string
    allowedTools: string[]
    lastUsedAt: string | null
}

type Project = {
    id: string
    displayName: string
}

type AvailableServer = {
    id: string
    displayName: string
    scope: 'platform' | 'project'
    tools: ToolView[]
}

type GrantDetail = {
    id: string
    serverId: string
    toolName: string
    allowedTools: string[]
}

type CreatedGrant = {
    id: string
    token: string
    serverUrl: string
}

type UpdatedGrant = {
    id: string
    serverUrl: string
}
