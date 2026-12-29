import { ConnectionSnapshot, FlowSnapshot, FolderSnapshot, ProjectContentOperation, ProjectStateSnapshot, TableSnapshot } from '@librepieces/plugin-sdk/server'
import { StoredState } from './schemas'

export const projectDiff = {
    compute({ source, target }: { source: StoredState, target: ProjectStateSnapshot }): ProjectDiff {
        const flowChanges = diffFlows({ source: source.flows, target: target.flows })
        const tableChanges = diffTables({ source: source.tables, target: target.tables })
        const connectionChanges = diffConnections({ source: source.connections, target: target.connections })
        const folderOperations = diffFolders({ source: source.folders, target: target.folders })
        return {
            plan: {
                flows: flowChanges.map((change) => change.item),
                tables: tableChanges.map((change) => change.item),
                connections: connectionChanges.map((change) => change.item),
                errors: [],
            },
            flowChanges,
            otherOperations: [
                ...folderOperations,
                ...connectionChanges.map((change) => change.operation),
                ...tableChanges.map((change) => change.operation),
            ],
        }
    },

    operationsFor({ diff, selectedFlowsIds }: { diff: ProjectDiff, selectedFlowsIds: string[] | null | undefined }): ProjectContentOperation[] {
        const selected = selectedFlowsIds ?? null
        const flows = diff.flowChanges
            .filter((change) => selected === null || selected.includes(change.item.flow.id) || selected.includes(change.externalId))
            .map((change) => change.operation)
        return [...diff.otherOperations, ...flows]
    },

    isEmpty({ plan }: { plan: SyncPlan }): boolean {
        return plan.flows.length === 0 && plan.tables.length === 0 && plan.connections.length === 0
    },
}

function diffFlows({ source, target }: { source: FlowSnapshot[] | undefined, target: FlowSnapshot[] }): FlowChange[] {
    if (source === undefined) {
        return []
    }
    const targetByExternalId = new Map(target.map((flow) => [flow.externalId, flow]))
    const sourceExternalIds = new Set(source.map((flow) => flow.externalId))
    const upserts = source.flatMap((flow): FlowChange[] => {
        const current = targetByExternalId.get(flow.externalId)
        if (current === undefined) {
            return [{
                externalId: flow.externalId,
                item: { type: 'CREATE_FLOW', flow: summary({ flow }) },
                operation: { kind: 'flow', op: 'create', flow },
            }]
        }
        if (canonical({ value: comparableFlow({ flow }) }) === canonical({ value: comparableFlow({ flow: current }) })) {
            return []
        }
        return [{
            externalId: flow.externalId,
            item: { type: 'UPDATE_FLOW', flow: summary({ flow: current }), targetFlow: summary({ flow }) },
            operation: { kind: 'flow', op: 'update', flow },
        }]
    })
    const deletions = target
        .filter((flow) => !sourceExternalIds.has(flow.externalId))
        .map((flow): FlowChange => ({
            externalId: flow.externalId,
            item: { type: 'DELETE_FLOW', flow: summary({ flow }) },
            operation: { kind: 'flow', op: 'delete', externalId: flow.externalId },
        }))
    return [...upserts, ...deletions]
}

function diffTables({ source, target }: { source: TableSnapshot[] | undefined, target: TableSnapshot[] }): TableChange[] {
    if (source === undefined) {
        return []
    }
    const targetByExternalId = new Map(target.map((table) => [table.externalId, table]))
    const sourceExternalIds = new Set(source.map((table) => table.externalId))
    const upserts = source.flatMap((table): TableChange[] => {
        const current = targetByExternalId.get(table.externalId)
        if (current === undefined) {
            return [{ item: { type: 'CREATE_TABLE', tableState: table }, operation: { kind: 'table', op: 'create', table } }]
        }
        if (canonical({ value: comparableTable({ table }) }) === canonical({ value: comparableTable({ table: current }) })) {
            return []
        }
        return [{ item: { type: 'UPDATE_TABLE', tableState: current, newTableState: table }, operation: { kind: 'table', op: 'update', table } }]
    })
    const deletions = target
        .filter((table) => !sourceExternalIds.has(table.externalId))
        .map((table): TableChange => ({ item: { type: 'DELETE_TABLE', tableState: table }, operation: { kind: 'table', op: 'delete', externalId: table.externalId } }))
    return [...upserts, ...deletions]
}

function diffConnections({ source, target }: { source: ConnectionSnapshot[] | undefined, target: ConnectionSnapshot[] }): ConnectionChange[] {
    const targetByExternalId = new Map(target.map((connection) => [connection.externalId, connection]))
    return (source ?? []).flatMap((connection): ConnectionChange[] => {
        const current = targetByExternalId.get(connection.externalId)
        if (current === undefined) {
            return [{ item: { type: 'CREATE_CONNECTION', connectionState: connection }, operation: { kind: 'connection', op: 'create', connection } }]
        }
        if (current.displayName === connection.displayName) {
            return []
        }
        return [{ item: { type: 'UPDATE_CONNECTION', connectionState: current, newConnectionState: connection }, operation: { kind: 'connection', op: 'update', connection } }]
    })
}

function diffFolders({ source, target }: { source: FolderSnapshot[] | undefined, target: FolderSnapshot[] }): ProjectContentOperation[] {
    const targetByExternalId = new Map(target.map((folder) => [folder.externalId, folder]))
    return (source ?? []).flatMap((folder): ProjectContentOperation[] => {
        const current = targetByExternalId.get(folder.externalId)
        if (current !== undefined && current.displayName === folder.displayName && current.displayOrder === folder.displayOrder) {
            return []
        }
        return [{ kind: 'folder', op: current === undefined ? 'create' : 'update', folder }]
    })
}

function summary({ flow }: { flow: FlowSnapshot }): { id: string, displayName: string } {
    return { id: flow.id, displayName: flow.version.displayName }
}

function comparableFlow({ flow }: { flow: FlowSnapshot }): unknown {
    return {
        displayName: flow.version.displayName,
        trigger: withoutVolatile({ value: flow.version.trigger }),
        schemaVersion: flow.version.schemaVersion,
        notes: withoutVolatile({ value: flow.version.notes ?? [] }),
        folderExternalId: flow.folderExternalId,
    }
}

function comparableTable({ table }: { table: TableSnapshot }): unknown {
    return {
        name: table.name,
        status: table.status,
        trigger: table.trigger,
        fields: table.fields.map((field) => ({ name: field.name, type: field.type, externalId: field.externalId, data: field.data })),
    }
}

function withoutVolatile({ value }: { value: unknown }): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => withoutVolatile({ value: item }))
    }
    if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(Object.entries(value)
            .filter(([key]) => !VOLATILE_KEYS.has(key))
            .map(([key, entry]) => [key, withoutVolatile({ value: entry })]))
    }
    return value
}

function canonical({ value }: { value: unknown }): string {
    return JSON.stringify(sortKeys({ value }))
}

function sortKeys({ value }: { value: unknown }): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => sortKeys({ value: item }))
    }
    if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(Object.entries(value)
            .filter(([, entry]) => entry !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, entry]) => [key, sortKeys({ value: entry })]))
    }
    return value
}

const VOLATILE_KEYS = new Set(['valid', 'sampleData', 'lastUpdatedDate', 'created', 'updated'])

export type FlowPlanItem =
    | { type: 'CREATE_FLOW', flow: { id: string, displayName: string } }
    | { type: 'UPDATE_FLOW', flow: { id: string, displayName: string }, targetFlow: { id: string, displayName: string } }
    | { type: 'DELETE_FLOW', flow: { id: string, displayName: string } }

export type TablePlanItem =
    | { type: 'CREATE_TABLE', tableState: TableSnapshot }
    | { type: 'UPDATE_TABLE', tableState: TableSnapshot, newTableState: TableSnapshot }
    | { type: 'DELETE_TABLE', tableState: TableSnapshot }

export type ConnectionPlanItem =
    | { type: 'CREATE_CONNECTION', connectionState: ConnectionSnapshot }
    | { type: 'UPDATE_CONNECTION', connectionState: ConnectionSnapshot, newConnectionState: ConnectionSnapshot }

export type SyncPlan = {
    flows: FlowPlanItem[]
    tables: TablePlanItem[]
    connections: ConnectionPlanItem[]
    errors: { flowId: string, message: string }[]
}

export type ProjectDiff = {
    plan: SyncPlan
    flowChanges: FlowChange[]
    otherOperations: ProjectContentOperation[]
}

type FlowChange = {
    externalId: string
    item: FlowPlanItem
    operation: ProjectContentOperation
}

type TableChange = {
    item: TablePlanItem
    operation: ProjectContentOperation
}

type ConnectionChange = {
    item: ConnectionPlanItem
    operation: ProjectContentOperation
}
