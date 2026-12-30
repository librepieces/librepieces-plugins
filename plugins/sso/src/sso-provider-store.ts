import { Row, SqlExecutor } from '@librepieces/plugin-sdk/server'
import { LiveSaml, platformStore } from './platform-store'
import { SP_ENTITY_ID } from './settings'
import { values } from './values'

async function findLive({ executor, platformId, lock }: { executor: SqlExecutor, platformId: string, lock: boolean }): Promise<SsoProviderRow | null> {
    const [row] = await executor.query({
        sql: lock ? `${SELECT_LIVE} FOR UPDATE` : SELECT_LIVE,
        params: [platformId],
    })
    return row === undefined ? null : toProvider({ row })
}

async function findOwn({ executor, platformId, id, lock }: { executor: SqlExecutor, platformId: string, id: string, lock: boolean }): Promise<SsoProviderRow | null> {
    const [row] = await executor.query({
        sql: lock ? `${SELECT_OWN} FOR UPDATE` : SELECT_OWN,
        params: [id, platformId],
    })
    return row === undefined ? null : toProvider({ row })
}

async function list({ executor, platformId }: { executor: SqlExecutor, platformId: string }): Promise<SsoProviderRow[]> {
    const rows = await executor.query({
        sql: 'SELECT * FROM "sso_provider" WHERE "platformId" = $1 ORDER BY "created" ASC',
        params: [platformId],
    })
    return rows.map((row) => toProvider({ row }))
}

async function insert({ executor, id, platformId, status, saml }: { executor: SqlExecutor, id: string, platformId: string, status: SsoProviderStatus, saml: LiveSaml }): Promise<SsoProviderRow> {
    const [row] = await executor.query({
        sql: `INSERT INTO "sso_provider" ("id", "created", "updated", "platformId", "protocol", "status", "config")
            VALUES ($1, now(), now(), $2, $3, $4, $5::jsonb) RETURNING *`,
        params: [id, platformId, SAML_PROTOCOL, status, JSON.stringify(configOf({ saml }))],
    })
    if (row === undefined) {
        throw new Error('sso_provider insert returned no row')
    }
    return toProvider({ row })
}

async function update({ executor, platformId, id, status, saml }: { executor: SqlExecutor, platformId: string, id: string, status: SsoProviderStatus, saml: LiveSaml }): Promise<SsoProviderRow> {
    const [row] = await executor.query({
        sql: 'UPDATE "sso_provider" SET "status" = $1, "config" = $2::jsonb, "updated" = now() WHERE "id" = $3 AND "platformId" = $4 RETURNING *',
        params: [status, JSON.stringify(configOf({ saml })), id, platformId],
    })
    if (row === undefined) {
        throw new Error('sso_provider update returned no row')
    }
    return toProvider({ row })
}

async function setStatus({ executor, platformId, id, status }: { executor: SqlExecutor, platformId: string, id: string, status: SsoProviderStatus }): Promise<void> {
    await executor.query({
        sql: 'UPDATE "sso_provider" SET "status" = $1, "updated" = now() WHERE "id" = $2 AND "platformId" = $3',
        params: [status, id, platformId],
    })
}

async function remove({ executor, platformId, id }: { executor: SqlExecutor, platformId: string, id: string }): Promise<void> {
    await executor.query({
        sql: 'DELETE FROM "sso_provider" WHERE "id" = $1 AND "platformId" = $2',
        params: [id, platformId],
    })
}

function summaryOf({ provider }: { provider: SsoProviderRow }): SsoProviderSummary {
    return {
        id: provider.id,
        created: provider.created,
        updated: provider.updated,
        platformId: provider.platformId,
        protocol: SAML_PROTOCOL,
        status: provider.status,
    }
}

function sameSaml({ left, right }: { left: LiveSaml, right: LiveSaml }): boolean {
    return JSON.stringify(platformStore.liveSamlOf({ saml: left })) === JSON.stringify(platformStore.liveSamlOf({ saml: right }))
}

function configOf({ saml }: { saml: LiveSaml }): SamlProviderConfig {
    return { ...platformStore.liveSamlOf({ saml }), spEntityId: SP_ENTITY_ID }
}

function toProvider({ row }: { row: Row }): SsoProviderRow {
    const config = values.json({ row, key: 'config' })
    return {
        id: values.text({ row, key: 'id' }),
        created: values.text({ row, key: 'created' }),
        updated: values.text({ row, key: 'updated' }),
        platformId: values.text({ row, key: 'platformId' }),
        status: statusOf({ value: values.text({ row, key: 'status' }) }),
        saml: samlOf({ config }),
    }
}

function statusOf({ value }: { value: string }): SsoProviderStatus {
    return STATUSES.find((status) => status === value) ?? 'DISABLED'
}

function samlOf({ config }: { config: unknown }): LiveSaml {
    if (typeof config !== 'object' || config === null) {
        return { idpMetadata: '', idpCertificate: '' }
    }
    const idpMetadata = 'idpMetadata' in config && typeof config.idpMetadata === 'string' ? config.idpMetadata : ''
    const idpCertificate = 'idpCertificate' in config && typeof config.idpCertificate === 'string' ? config.idpCertificate : ''
    const mapping = 'attributeMapping' in config ? mappingOf({ value: config.attributeMapping }) : undefined
    return { idpMetadata, idpCertificate, ...(mapping === undefined ? {} : { attributeMapping: mapping }) }
}

function mappingOf({ value }: { value: unknown }): LiveSaml['attributeMapping'] {
    if (typeof value !== 'object' || value === null) {
        return undefined
    }
    const email = 'email' in value && typeof value.email === 'string' ? value.email : null
    const firstName = 'firstName' in value && typeof value.firstName === 'string' ? value.firstName : null
    const lastName = 'lastName' in value && typeof value.lastName === 'string' ? value.lastName : null
    if (email === null || firstName === null || lastName === null) {
        return undefined
    }
    return { email, firstName, lastName }
}

export const ssoProviderStore = {
    findLive,
    findOwn,
    list,
    insert,
    update,
    setStatus,
    remove,
    summaryOf,
    sameSaml,
}

const SELECT_LIVE = 'SELECT * FROM "sso_provider" WHERE "platformId" = $1 AND "status" <> \'DRAFT\' LIMIT 1'
const SELECT_OWN = 'SELECT * FROM "sso_provider" WHERE "id" = $1 AND "platformId" = $2'
const SAML_PROTOCOL = 'SAML'
const STATUSES: SsoProviderStatus[] = ['ENABLED', 'DISABLED', 'DRAFT']

export type SsoProviderStatus = 'ENABLED' | 'DISABLED' | 'DRAFT'

export type SsoProviderRow = {
    id: string
    created: string
    updated: string
    platformId: string
    status: SsoProviderStatus
    saml: LiveSaml
}

export type SsoProviderSummary = {
    id: string
    created: string
    updated: string
    platformId: string
    protocol: 'SAML'
    status: SsoProviderStatus
}

type SamlProviderConfig = LiveSaml & { spEntityId: string }
