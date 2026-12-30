import { createHash } from 'node:crypto'
import { PluginCache, PluginSecrets } from '@librepieces/plugin-sdk/server'

function create({ cache, secrets }: { cache: PluginCache, secrets: PluginSecrets }): SecretCache {
    return {
        getSecret: async (key) => {
            const sealed = await cache.get({ key: secretKey(key) })
            return sealed === null ? null : secrets.decrypt(sealed)
        },
        setSecret: async ({ value, ...key }) => {
            await cache.set({ key: secretKey(key), value: await secrets.encrypt(value), ttlSeconds: TTL_SECONDS })
        },
        isConnected: async ({ platformId, connectionId }) => (await cache.get({ key: checkKey({ platformId, connectionId }) })) !== null,
        markConnected: async ({ platformId, connectionId }) => {
            await cache.set({ key: checkKey({ platformId, connectionId }), value: '1', ttlSeconds: TTL_SECONDS })
        },
        clear: async ({ platformId, connectionId }) => {
            if (connectionId === null) {
                await cache.deletePrefix({ prefix: `secret:${platformId}:` })
                await cache.deletePrefix({ prefix: `check:${platformId}:` })
                return
            }
            await cache.deletePrefix({ prefix: `secret:${platformId}:${connectionId}:` })
            await cache.delete({ key: checkKey({ platformId, connectionId }) })
        },
    }
}

function secretKey({ platformId, connectionId, params }: SecretKey): string {
    const digest = createHash('sha256').update(JSON.stringify(params)).digest('hex')
    return `secret:${platformId}:${connectionId}:${digest}`
}

function checkKey({ platformId, connectionId }: { platformId: string, connectionId: string }): string {
    return `check:${platformId}:${connectionId}`
}

const TTL_SECONDS = 60 * 60

export const secretCache = { create }

type SecretKey = {
    platformId: string
    connectionId: string
    params: string[]
}

export type SecretCache = {
    getSecret(key: SecretKey): Promise<string | null>
    setSecret(params: SecretKey & { value: string }): Promise<void>
    isConnected(params: { platformId: string, connectionId: string }): Promise<boolean>
    markConnected(params: { platformId: string, connectionId: string }): Promise<void>
    clear(params: { platformId: string, connectionId: string | null }): Promise<void>
}
