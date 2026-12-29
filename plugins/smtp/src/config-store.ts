import type { PluginDatabase, PluginSecrets, Row, SqlMigration } from '@librepieces/plugin-sdk/server'

export function createConfigStore({ database, secrets }: { database: PluginDatabase, secrets: PluginSecrets }): ConfigStore {
    const cache = new Map<string, SmtpConfig>()

    return {
        async load() {
            const rows = await database.query({ sql: `SELECT * FROM "${TABLE}"` })
            cache.clear()
            for (const row of rows) {
                const config = await fromRow({ row, secrets })
                cache.set(config.platformId, config)
            }
        },
        get({ platformId }) {
            if (platformId !== null) {
                const found = cache.get(platformId)
                if (found !== undefined) {
                    return found
                }
            }
            return cache.size === 1 ? [...cache.values()][0] ?? null : null
        },
        hasAny() {
            return cache.size > 0
        },
        async save({ config }) {
            const sealed = config.password === null ? null : await secrets.encrypt(config.password)
            await database.query({
                sql: `INSERT INTO "${TABLE}" ("platformId", "host", "port", "secure", "username", "password", "senderEmail", "senderName", "updatedAt")
                      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
                      ON CONFLICT ("platformId") DO UPDATE SET "host" = $2, "port" = $3, "secure" = $4, "username" = $5, "password" = $6, "senderEmail" = $7, "senderName" = $8, "updatedAt" = now()`,
                params: [config.platformId, config.host, config.port, config.secure, config.username, sealed, config.senderEmail, config.senderName],
            })
            cache.set(config.platformId, config)
        },
        async remove({ platformId }) {
            await database.query({ sql: `DELETE FROM "${TABLE}" WHERE "platformId" = $1`, params: [platformId] })
            cache.delete(platformId)
        },
    }
}

async function fromRow({ row, secrets }: { row: Row, secrets: PluginSecrets }): Promise<SmtpConfig> {
    const sealed = row.password
    return {
        platformId: String(row.platformId),
        host: String(row.host),
        port: Number(row.port),
        secure: row.secure === true,
        username: typeof row.username === 'string' ? row.username : null,
        password: typeof sealed === 'string' ? await secrets.decrypt(sealed) : null,
        senderEmail: String(row.senderEmail),
        senderName: String(row.senderName),
    }
}

const TABLE = 'lp_smtp_config'

export const MIGRATIONS: SqlMigration[] = [
    {
        id: '0001-create-config',
        up: `CREATE TABLE "${TABLE}" (
            "platformId" varchar(21) PRIMARY KEY,
            "host" varchar NOT NULL,
            "port" integer NOT NULL,
            "secure" boolean NOT NULL,
            "username" varchar,
            "password" text,
            "senderEmail" varchar NOT NULL,
            "senderName" varchar NOT NULL,
            "updatedAt" timestamptz NOT NULL DEFAULT now()
        )`,
    },
]

export type SmtpConfig = {
    platformId: string
    host: string
    port: number
    secure: boolean
    username: string | null
    password: string | null
    senderEmail: string
    senderName: string
}

export type ConfigStore = {
    load(): Promise<void>
    get(params: { platformId: string | null }): SmtpConfig | null
    hasAny(): boolean
    save(params: { config: SmtpConfig }): Promise<void>
    remove(params: { platformId: string }): Promise<void>
}
