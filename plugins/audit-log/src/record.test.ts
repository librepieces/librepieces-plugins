import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ApplicationEventRecord, PluginDatabase, Row, SqlQuery } from '@librepieces/plugin-sdk/server'
import { auditEventRecorder } from './record'

describe('audit event recorder', () => {
    it('stores Date values in the event data as ISO strings', async () => {
        const fake = fakeDatabase({ projectName: 'Sales' })
        const startTime = new Date('2026-12-01T10:00:00.000Z')
        await auditEventRecorder.record({ database: fake.database, event: flowRunEvent({ data: { flowRun: { id: 'run1', startTime, finishTime: new Date('2026-12-01T10:00:05.000Z') } } }) })
        const stored = fake.insertedData()
        assert.deepEqual(stored.flowRun, { id: 'run1', startTime: '2026-12-01T10:00:00.000Z', finishTime: '2026-12-01T10:00:05.000Z' })
    })

    it('stores an invalid Date as null', async () => {
        const fake = fakeDatabase({ projectName: 'Sales' })
        await auditEventRecorder.record({ database: fake.database, event: flowRunEvent({ data: { flowRun: { id: 'run1', finishTime: new Date(Number.NaN) } } }) })
        assert.deepEqual(fake.insertedData().flowRun, { id: 'run1', finishTime: null })
    })

    it('adds the project name to the data of a worker event that carries only a projectId', async () => {
        const fake = fakeDatabase({ projectName: 'Sales' })
        await auditEventRecorder.record({ database: fake.database, event: flowRunEvent({ data: { flowRun: { id: 'run1' } } }) })
        assert.deepEqual(fake.insertedData().project, { displayName: 'Sales' })
        assert.equal(fake.insertedParams()[6], 'Sales')
    })

    it('keeps the project the event data already has', async () => {
        const fake = fakeDatabase({ projectName: 'Sales' })
        await auditEventRecorder.record({ database: fake.database, event: flowRunEvent({ data: { project: { displayName: 'Own', id: 'p1' } } }) })
        assert.deepEqual(fake.insertedData().project, { displayName: 'Own', id: 'p1' })
    })

    it('removes NUL characters from nested strings and keys', async () => {
        const fake = fakeDatabase({ projectName: null })
        await auditEventRecorder.record({ database: fake.database, event: flowRunEvent({ data: { ['a\u0000b']: ['x\u0000y'] } }) })
        assert.deepEqual(fake.insertedData(), { ab: ['xy'] })
    })

    it('records the invitee as the actor of an accepted invitation that has no user yet', async () => {
        const fake = fakeDatabase({ projectName: null })
        const event = { ...flowRunEvent({ data: { invitation: { id: 'inv1', email: 'new@example.test' } } }), action: 'user.invitation.accepted' }
        await auditEventRecorder.record({ database: fake.database, event })
        assert.equal(fake.insertedParams()[5], 'new@example.test')
    })

    it('keeps an empty actor for other events without a user', async () => {
        const fake = fakeDatabase({ projectName: null })
        await auditEventRecorder.record({ database: fake.database, event: flowRunEvent({ data: { invitation: { email: 'x@example.test' } } }) })
        assert.equal(fake.insertedParams()[5], null)
    })
})

function flowRunEvent({ data }: { data: Record<string, unknown> }): ApplicationEventRecord {
    return {
        id: 'event1',
        created: '2026-12-01T10:00:05.000Z',
        action: 'flow.run.finished',
        platformId: 'platform1',
        projectId: 'project1',
        projectDisplayName: null,
        userId: null,
        userEmail: null,
        ip: null,
        data,
    }
}

function fakeDatabase({ projectName }: { projectName: string | null }): FakeDatabase {
    const queries: SqlQuery[] = []
    const database: PluginDatabase = {
        query: async (query) => {
            queries.push(query)
            if (query.sql.startsWith('SELECT')) {
                const rows: Row[] = projectName === null ? [] : [{ displayName: projectName }]
                return rows
            }
            return []
        },
        transaction: async () => {
            throw new Error('transaction is not used by the recorder')
        },
        migrations: () => undefined,
    }
    const insert = (): SqlQuery => {
        const found = queries.find((query) => query.sql.startsWith('INSERT'))
        if (found === undefined) {
            throw new Error('no INSERT was run')
        }
        return found
    }
    return {
        database,
        insertedParams: () => insert().params ?? [],
        insertedData: () => {
            const json = insert().params?.[7]
            if (typeof json !== 'string') {
                throw new Error('data parameter is not a JSON string')
            }
            const parsed: unknown = JSON.parse(json)
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                throw new Error('data is not an object')
            }
            return Object.fromEntries(Object.entries(parsed))
        },
    }
}

type FakeDatabase = {
    database: PluginDatabase
    insertedParams: () => NonNullable<SqlQuery['params']>
    insertedData: () => Record<string, unknown>
}
