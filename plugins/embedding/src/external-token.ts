import { createPublicKey, KeyObject, verify } from 'node:crypto'
import { pluginError, ServerContext } from '@librepieces/plugin-sdk/server'
import { values } from './values'

async function verifyToken({ ctx, token, nowSeconds }: { ctx: ServerContext, token: string, nowSeconds: number }): Promise<VerifiedToken> {
    const parts = token.split('.')
    const [encodedHeader, encodedPayload, encodedSignature] = parts
    if (parts.length !== 3 || encodedHeader === undefined || encodedPayload === undefined || encodedSignature === undefined) {
        throw invalidToken({ reason: 'malformed' })
    }
    const header = decodeJson({ part: encodedHeader })
    const kid = values.field({ value: header, key: 'kid' })
    if (values.field({ value: header, key: 'alg' }) !== 'RS256' || typeof kid !== 'string' || kid.length === 0) {
        throw invalidToken({ reason: 'unsupported header' })
    }
    const rows = await ctx.database.query({ sql: 'SELECT "platformId", "publicKey" FROM "signing_key" WHERE "id" = $1', params: [kid] })
    const row = rows[0]
    if (row === undefined) {
        throw invalidToken({ reason: 'unknown signing key' })
    }
    const publicKey = parsePublicKey({ pem: String(row.publicKey) })
    const signed = Buffer.from(`${encodedHeader}.${encodedPayload}`)
    const signature = Buffer.from(encodedSignature, 'base64url')
    if (publicKey === null || !safeVerify({ data: signed, key: publicKey, signature })) {
        throw invalidToken({ reason: 'bad signature' })
    }
    const payload = decodeJson({ part: encodedPayload })
    assertTimeClaims({ payload, nowSeconds })
    return { platformId: String(row.platformId), signingKeyId: kid, claims: parseClaims({ payload }) }
}

function decodeJson({ part }: { part: string }): Record<string, unknown> {
    try {
        const decoded: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
        if (values.isRecord(decoded)) {
            return decoded
        }
    }
    catch {
        throw invalidToken({ reason: 'malformed' })
    }
    throw invalidToken({ reason: 'malformed' })
}

function parsePublicKey({ pem }: { pem: string }): KeyObject | null {
    try {
        return createPublicKey(pem)
    }
    catch {
        return null
    }
}

function safeVerify({ data, key, signature }: { data: Buffer, key: KeyObject, signature: Buffer }): boolean {
    try {
        return verify('sha256', data, key, signature)
    }
    catch {
        return false
    }
}

function assertTimeClaims({ payload, nowSeconds }: { payload: Record<string, unknown>, nowSeconds: number }): void {
    const exp = payload.exp
    if (typeof exp !== 'number' || !Number.isFinite(exp)) {
        throw invalidToken({ reason: 'missing exp claim' })
    }
    if (exp <= nowSeconds - CLOCK_TOLERANCE_SECONDS) {
        throw invalidToken({ reason: 'expired' })
    }
    const nbf = payload.nbf
    if (nbf !== undefined && (typeof nbf !== 'number' || nbf > nowSeconds + CLOCK_TOLERANCE_SECONDS)) {
        throw invalidToken({ reason: 'not active yet' })
    }
}

function parseClaims({ payload }: { payload: Record<string, unknown> }): ExternalClaims {
    const externalUserId = requiredId({ payload, key: 'externalUserId' })
    const externalProjectId = requiredId({ payload, key: 'externalProjectId' })
    const firstName = typeof payload.firstName === 'string' ? payload.firstName.trim() : ''
    const lastName = typeof payload.lastName === 'string' ? payload.lastName.trim() : ''
    return {
        externalUserId,
        externalProjectId,
        firstName: firstName.slice(0, MAX_NAME_LENGTH),
        lastName: lastName.slice(0, MAX_NAME_LENGTH),
        roleName: roleNameOf({ value: payload.role }),
        concurrencyPool: concurrencyPoolOf({ payload }),
        pieceSetKey: pieceSetKeyOf({ payload }),
    }
}

function pieceSetKeyOf({ payload }: { payload: Record<string, unknown> }): string | null | undefined {
    if (payload.version === 'v4') {
        return values.optionalString({ value: payload.pieceSet })
    }
    const filterType = payload.piecesFilterType
    if (filterType === undefined || filterType === null) {
        return undefined
    }
    if (filterType === PIECES_FILTER_NONE) {
        return null
    }
    if (filterType !== PIECES_FILTER_ALLOWED) {
        throw invalidClaims({ message: `piecesFilterType must be ${PIECES_FILTER_NONE} or ${PIECES_FILTER_ALLOWED}` })
    }
    const tags = payload.piecesTags
    if (tags !== undefined && !Array.isArray(tags)) {
        throw invalidClaims({ message: 'piecesTags must be an array of strings' })
    }
    const firstTag = Array.isArray(tags) ? values.optionalString({ value: tags[0] }) : undefined
    return firstTag ?? null
}

function requiredId({ payload, key }: { payload: Record<string, unknown>, key: string }): string {
    const value = values.optionalString({ value: payload[key] })
    if (value === undefined || value.length > MAX_ID_LENGTH) {
        throw invalidClaims({ message: `${key} must be a non-empty string of at most ${MAX_ID_LENGTH} characters` })
    }
    return value
}

function roleNameOf({ value }: { value: unknown }): string {
    const role = values.optionalString({ value })
    if (role === undefined) {
        return DEFAULT_ROLE
    }
    return DEFAULT_ROLES.find((candidate) => candidate.toLowerCase() === role.toLowerCase()) ?? role
}

function concurrencyPoolOf({ payload }: { payload: Record<string, unknown> }): { key: string, limit: number } | undefined {
    const key = values.optionalString({ value: payload.concurrencyPoolKey })
    const limit = payload.concurrencyPoolLimit
    if (key === undefined && limit === undefined) {
        return undefined
    }
    if (key === undefined || typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
        throw invalidClaims({ message: 'concurrencyPoolKey and concurrencyPoolLimit (a positive integer) must be set together' })
    }
    return { key, limit }
}

function invalidToken({ reason }: { reason: string }): Error {
    return pluginError({ status: 401, code: 'INVALID_BEARER_TOKEN', params: { message: `Invalid external token: ${reason}` } })
}

function invalidClaims({ message }: { message: string }): Error {
    return pluginError({ status: 400, code: 'VALIDATION', params: { message } })
}

export const externalToken = {
    verify: verifyToken,
    parseClaims,
}

const DEFAULT_ROLE = 'Editor'
const DEFAULT_ROLES = ['Admin', 'Editor', 'Viewer']
const CLOCK_TOLERANCE_SECONDS = 0
const MAX_ID_LENGTH = 255
const MAX_NAME_LENGTH = 255
const PIECES_FILTER_NONE = 'NONE'
const PIECES_FILTER_ALLOWED = 'ALLOWED'

export type ExternalClaims = {
    externalUserId: string
    externalProjectId: string
    firstName: string
    lastName: string
    roleName: string
    concurrencyPool: { key: string, limit: number } | undefined
    pieceSetKey: string | null | undefined
}

export type VerifiedToken = {
    platformId: string
    signingKeyId: string
    claims: ExternalClaims
}
