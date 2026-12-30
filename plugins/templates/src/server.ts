import { defineServerPlugin, PlatformTemplateInput, PlatformTemplateRecord, PlatformTemplateUpdate, SqlExecutor, SqlValue } from '@librepieces/plugin-sdk/server'
import { templateRows } from './rows'

export default defineServerPlugin({
    id: 'templates',
    register(ctx) {
        ctx.plan.grant({ features: ['manageTemplatesEnabled'] })
        ctx.templates.provide({
            create: async ({ platformId, template }) => {
                const id = ctx.ids.newId()
                await ctx.database.query({
                    sql: INSERT_SQL,
                    params: [id, platformId, CUSTOM, PUBLISHED, ...insertValues({ template })],
                })
                const record = await selectOne({ executor: ctx.database, id })
                if (record === null) {
                    throw new Error(`Custom template ${id} was not stored`)
                }
                return record
            },
            update: async ({ id, template }) => ctx.database.transaction(async (tx) => {
                const existing = await selectOne({ executor: tx, id })
                if (existing === null) {
                    return null
                }
                const assignments = updateAssignments({ template })
                const sets = assignments.map((assignment, index) => `"${assignment.column}" = $${index + 3}${assignment.cast}`)
                await tx.query({
                    sql: `UPDATE "template" SET ${['"updated" = now()', ...sets].join(', ')} WHERE "id" = $1 AND "type" = $2`,
                    params: [id, CUSTOM, ...assignments.map((assignment) => assignment.value)],
                })
                return selectOne({ executor: tx, id })
            }),
        })
        ctx.log.info('Custom templates ready')
    },
})

async function selectOne({ executor, id }: { executor: SqlExecutor, id: string }): Promise<PlatformTemplateRecord | null> {
    const rows = await executor.query({
        sql: `SELECT ${COLUMNS.map((column) => `"${column}"`).join(', ')} FROM "template" WHERE "id" = $1 AND "type" = $2`,
        params: [id, CUSTOM],
    })
    const row = rows[0]
    return row === undefined ? null : templateRows.toRecord({ row })
}

function insertValues({ template }: { template: PlatformTemplateInput }): SqlValue[] {
    return [
        template.name,
        template.summary,
        template.description,
        JSON.stringify(template.flows),
        JSON.stringify(template.tags),
        template.blogUrl,
        template.metadata === null ? null : JSON.stringify(template.metadata),
        template.author,
        template.categories,
        template.pieces,
    ]
}

function updateAssignments({ template }: { template: PlatformTemplateUpdate }): Assignment[] {
    const candidates: (Assignment | null)[] = [
        text({ column: 'name', value: template.name }),
        text({ column: 'summary', value: template.summary }),
        text({ column: 'description', value: template.description }),
        text({ column: 'status', value: template.status }),
        template.blogUrl === undefined ? null : { column: 'blogUrl', value: template.blogUrl, cast: '' },
        template.tags === undefined ? null : json({ column: 'tags', value: template.tags }),
        template.flows === undefined ? null : json({ column: 'flows', value: template.flows }),
        template.metadata === undefined ? null : { column: 'metadata', value: template.metadata === null ? null : JSON.stringify(template.metadata), cast: '::jsonb' },
        template.categories === undefined ? null : { column: 'categories', value: template.categories, cast: '' },
        template.pieces === undefined ? null : { column: 'pieces', value: template.pieces, cast: '' },
    ]
    return candidates.filter((candidate): candidate is Assignment => candidate !== null)
}

function text({ column, value }: { column: string, value: string | undefined }): Assignment | null {
    return value === undefined ? null : { column, value, cast: '' }
}

function json({ column, value }: { column: string, value: unknown }): Assignment {
    return { column, value: JSON.stringify(value), cast: '::jsonb' }
}

const CUSTOM = 'CUSTOM'

const PUBLISHED = 'PUBLISHED'

const COLUMNS = ['id', 'created', 'updated', 'platformId', 'type', 'status', 'name', 'summary', 'description', 'flows', 'tables', 'tags', 'blogUrl', 'metadata', 'author', 'categories', 'pieces']

const INSERT_SQL = `INSERT INTO "template" ("id", "created", "updated", "platformId", "type", "status", "name", "summary", "description", "flows", "tags", "blogUrl", "metadata", "author", "categories", "pieces")
VALUES ($1, now(), now(), $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11::jsonb, $12, $13, $14)`

type Assignment = {
    column: string
    value: SqlValue
    cast: string
}
