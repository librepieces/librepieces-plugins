import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ConnectionSnapshot, FlowSnapshot, FolderSnapshot, TableSnapshot } from '@librepieces/plugin-sdk/server'
import { schemas, StoredState } from './schemas'

export const repoLayout = {
    async writeFlows({ root, flows }: { root: string, flows: FlowSnapshot[] }): Promise<void> {
        await writeAll({ dir: path.join(root, 'flows'), items: flows.map((flow) => ({ externalId: flow.externalId, value: flow })) })
    },

    async writeTables({ root, tables }: { root: string, tables: TableSnapshot[] }): Promise<void> {
        await writeAll({ dir: path.join(root, 'tables'), items: tables.map((table) => ({ externalId: table.externalId, value: table })) })
    },

    async writeFolders({ root, folders }: { root: string, folders: FolderSnapshot[] }): Promise<void> {
        await writeAll({ dir: path.join(root, 'folders'), items: folders.map((folder) => ({ externalId: folder.externalId, value: folder })) })
    },

    async writeConnections({ root, connections }: { root: string, connections: ConnectionSnapshot[] }): Promise<void> {
        await writeAll({ dir: path.join(root, 'connections'), items: connections.map((connection) => ({ externalId: connection.externalId, value: connection })) })
    },

    async remove({ root, kind, externalIds }: { root: string, kind: 'flows' | 'tables', externalIds: string[] }): Promise<void> {
        for (const externalId of externalIds) {
            await rm(path.join(root, kind, fileNameFor({ externalId })), { force: true })
        }
    },

    async clear({ root }: { root: string }): Promise<void> {
        for (const kind of KINDS) {
            await rm(path.join(root, kind), { recursive: true, force: true })
        }
    },

    async markComplete({ root }: { root: string }): Promise<void> {
        for (const kind of KINDS) {
            await mkdir(path.join(root, kind), { recursive: true })
            await writeFile(path.join(root, kind, '.gitkeep'), '', 'utf8')
        }
    },

    async exists({ root }: { root: string }): Promise<boolean> {
        const info = await stat(root).catch(() => null)
        return info !== null && info.isDirectory()
    },

    async read({ root }: { root: string }): Promise<StoredState> {
        return schemas.StoredState.parse({
            flows: await readAll({ dir: path.join(root, 'flows') }),
            tables: await readAll({ dir: path.join(root, 'tables') }),
            folders: await readAll({ dir: path.join(root, 'folders') }),
            connections: await readAll({ dir: path.join(root, 'connections') }),
        })
    },

    fileNameFor,
}

function fileNameFor({ externalId }: { externalId: string }): string {
    if (SAFE_NAME_PATTERN.test(externalId)) {
        return `${externalId}.json`
    }
    return `x-${createHash('sha256').update(externalId).digest('hex').slice(0, 32)}.json`
}

async function writeAll({ dir, items }: { dir: string, items: { externalId: string, value: unknown }[] }): Promise<void> {
    if (items.length === 0) {
        return
    }
    await mkdir(dir, { recursive: true })
    for (const item of items) {
        await writeFile(path.join(dir, fileNameFor({ externalId: item.externalId })), `${JSON.stringify(item.value, null, 2)}\n`, 'utf8')
    }
}

async function readAll({ dir }: { dir: string }): Promise<unknown[] | undefined> {
    const names = await readdir(dir).catch(() => null)
    if (names === null) {
        return undefined
    }
    const files = names.filter((name) => name.endsWith('.json')).sort()
    const values: unknown[] = []
    for (const name of files) {
        values.push(JSON.parse(await readFile(path.join(dir, name), 'utf8')))
    }
    return values
}

const SAFE_NAME_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/

const KINDS = ['flows', 'tables', 'folders', 'connections'] as const
