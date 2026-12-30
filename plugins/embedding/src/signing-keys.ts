import { generateKeyPair } from 'node:crypto'
import { pluginError, PluginPrincipal, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { values } from './values'

export const signingKeys = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'GET',
            path: '/signing-keys',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const platformId = platformOf({ principal: request.principal })
                const rows = await ctx.database.query({
                    sql: `SELECT ${COLUMNS} FROM "signing_key" WHERE "platformId" = $1 ORDER BY "created" DESC, "id" DESC`,
                    params: [platformId],
                })
                return { body: { data: rows.map((row) => toSigningKey({ row })), next: null, previous: null } }
            },
        })
        ctx.http.route({
            method: 'GET',
            path: '/signing-keys/:id',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const platformId = platformOf({ principal: request.principal })
                const row = await findKey({ ctx, platformId, id: request.params.id ?? '' })
                return { body: toSigningKey({ row }) }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/signing-keys',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const platformId = platformOf({ principal: request.principal })
                const displayName = readDisplayName({ body: request.body })
                const pair = await newKeyPair()
                const rows = await ctx.database.query({
                    sql: `INSERT INTO "signing_key" ("id", "created", "updated", "displayName", "platformId", "publicKey", "algorithm") VALUES ($1, now(), now(), $2, $3, $4, $5) RETURNING ${COLUMNS}`,
                    params: [ctx.ids.newId(), displayName, platformId, pair.publicKey, KEY_ALGORITHM],
                })
                const row = rows[0]
                if (row === undefined) {
                    throw pluginError({ status: 500, code: 'SIGNING_KEY_NOT_SAVED' })
                }
                ctx.log.info('Signing key created', { platformId, signingKeyId: String(row.id) })
                const signingKey = toSigningKey({ row })
                ctx.events.emitApplicationEvent({
                    action: 'signing.key.created',
                    data: { signingKey: { id: signingKey.id, created: signingKey.created, updated: signingKey.updated, displayName: signingKey.displayName } },
                    actor: { request },
                })
                return { status: 201, body: { ...signingKey, privateKey: pair.privateKey } }
            },
        })
        ctx.http.route({
            method: 'DELETE',
            path: '/signing-keys/:id',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const platformId = platformOf({ principal: request.principal })
                const id = request.params.id ?? ''
                const deleted = await ctx.database.query({
                    sql: 'DELETE FROM "signing_key" WHERE "id" = $1 AND "platformId" = $2 RETURNING "id"',
                    params: [id, platformId],
                })
                if (deleted.length === 0) {
                    throw notFound({ id })
                }
                ctx.log.info('Signing key deleted', { platformId, signingKeyId: id })
                return { status: 200 }
            },
        })
    },
}

function platformOf({ principal }: { principal: PluginPrincipal | null }): string {
    if (principal === null) {
        throw pluginError({ status: 401, code: 'AUTHENTICATION' })
    }
    return principal.platformId
}

async function findKey({ ctx, platformId, id }: { ctx: ServerContext, platformId: string, id: string }): Promise<Row> {
    const rows = await ctx.database.query({
        sql: `SELECT ${COLUMNS} FROM "signing_key" WHERE "id" = $1 AND "platformId" = $2`,
        params: [id, platformId],
    })
    const row = rows[0]
    if (row === undefined) {
        throw notFound({ id })
    }
    return row
}

function readDisplayName({ body }: { body: unknown }): string {
    const displayName = values.field({ value: body, key: 'displayName' })
    if (typeof displayName !== 'string' || displayName.trim().length === 0 || displayName.length > MAX_DISPLAY_NAME_LENGTH) {
        throw pluginError({ status: 400, code: 'VALIDATION', params: { message: 'displayName must be a non-empty string' } })
    }
    return displayName.trim()
}

function newKeyPair(): Promise<{ publicKey: string, privateKey: string }> {
    return new Promise((resolve, reject) => {
        generateKeyPair('rsa', {
            modulusLength: RSA_MODULUS_LENGTH,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        }, (error, publicKey, privateKey) => {
            if (error !== null) {
                reject(error)
                return
            }
            resolve({ publicKey, privateKey })
        })
    })
}

function toSigningKey({ row }: { row: Row }): SigningKey {
    return {
        id: String(row.id),
        created: values.timestamp({ value: row.created }),
        updated: values.timestamp({ value: row.updated }),
        displayName: String(row.displayName),
        platformId: String(row.platformId),
        publicKey: String(row.publicKey),
        algorithm: String(row.algorithm),
    }
}

function notFound({ id }: { id: string }): Error {
    return pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'signing_key', entityId: id } })
}

const COLUMNS = '"id", "created", "updated", "displayName", "platformId", "publicKey", "algorithm"'
const KEY_ALGORITHM = 'RSA'
const RSA_MODULUS_LENGTH = 4096
const MAX_DISPLAY_NAME_LENGTH = 255

type SigningKey = {
    id: string
    created: string
    updated: string
    displayName: string
    platformId: string
    publicKey: string
    algorithm: string
}
