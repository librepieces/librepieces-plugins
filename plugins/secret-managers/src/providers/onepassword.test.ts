import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isPluginError } from '@librepieces/plugin-sdk/server'
import { OnePasswordClient, onePasswordProvider } from './onepassword'

describe('1Password provider', () => {
    it('validates the connection by signing in and listing vaults', async () => {
        const fake = fakeSdk({})
        const provider = onePasswordProvider.create({ connect: fake.connect })
        await provider.check({ config: { serviceAccountToken: VALID_TOKEN } })
        assert.deepEqual(fake.tokens, [VALID_TOKEN])
        assert.equal(fake.vaultLists(), 1)
    })

    it('rejects a token that is not an ops_ service account token without calling 1Password', async () => {
        const fake = fakeSdk({})
        const provider = onePasswordProvider.create({ connect: fake.connect })
        await assertPluginError({ work: provider.check({ config: { serviceAccountToken: 'not-a-token' } }), code: 'SECRET_MANAGER_CONNECTION_FAILED', message: /Invalid service account token/ })
        assert.equal(fake.tokens.length, 0)
    })

    it('rejects a token whose sign-in address is not a 1Password server', async () => {
        const fake = fakeSdk({})
        const provider = onePasswordProvider.create({ connect: fake.connect })
        const token = makeToken({ signInAddress: 'metadata.internal' })
        await assertPluginError({ work: provider.check({ config: { serviceAccountToken: token } }), code: 'SECRET_MANAGER_CONNECTION_FAILED', message: /not a 1Password server/ })
        assert.equal(fake.tokens.length, 0)
    })

    it('accepts the EU, CA and enterprise sign-in addresses', async () => {
        const fake = fakeSdk({})
        const provider = onePasswordProvider.create({ connect: fake.connect })
        for (const signInAddress of ['my.1password.eu', 'https://acme.1password.ca', 'acme.ent.1password.com']) {
            await provider.check({ config: { serviceAccountToken: makeToken({ signInAddress }) } })
        }
        assert.equal(fake.tokens.length, 3)
    })

    it('reports a failed sign-in as SECRET_MANAGER_CONNECTION_FAILED', async () => {
        const fake = fakeSdk({ connectError: 'invalid service account token' })
        const provider = onePasswordProvider.create({ connect: fake.connect })
        await assertPluginError({ work: provider.check({ config: { serviceAccountToken: VALID_TOKEN } }), code: 'SECRET_MANAGER_CONNECTION_FAILED', message: /invalid service account token/ })
    })

    it('reports a token that cannot list vaults as SECRET_MANAGER_CONNECTION_FAILED', async () => {
        const fake = fakeSdk({ listError: 'forbidden' })
        const provider = onePasswordProvider.create({ connect: fake.connect })
        await assertPluginError({ work: provider.check({ config: { serviceAccountToken: VALID_TOKEN } }), code: 'SECRET_MANAGER_CONNECTION_FAILED', message: /cannot list its vaults: forbidden/ })
    })

    it('resolves an op:// reference and reuses the signed-in client', async () => {
        const fake = fakeSdk({ secrets: { 'op://Prod/Stripe/api-key': 'sk_live_1', 'op://Prod/Db/main/password': 'pw' } })
        const provider = onePasswordProvider.create({ connect: fake.connect })
        const config = { serviceAccountToken: VALID_TOKEN }
        assert.equal(await provider.fetchSecret({ config, params: [' op://Prod/Stripe/api-key '] }), 'sk_live_1')
        assert.equal(await provider.fetchSecret({ config, params: ['op://Prod/Db/main/password'] }), 'pw')
        assert.equal(fake.tokens.length, 1)
    })

    it('signs in again once the cached client is older than ten minutes', async () => {
        const fake = fakeSdk({ secrets: { 'op://Prod/Stripe/api-key': 'sk_live_1' } })
        const clock = { now: 0 }
        const provider = onePasswordProvider.create({ connect: fake.connect, now: () => clock.now })
        const config = { serviceAccountToken: VALID_TOKEN }
        await provider.fetchSecret({ config, params: ['op://Prod/Stripe/api-key'] })
        clock.now = 11 * 60 * 1000
        await provider.fetchSecret({ config, params: ['op://Prod/Stripe/api-key'] })
        assert.equal(fake.tokens.length, 2)
    })

    it('retries once with a fresh client when the cached one fails', async () => {
        const fake = fakeSdk({ secrets: { 'op://Prod/Stripe/api-key': 'sk_live_1' }, failFirstResolve: true })
        const provider = onePasswordProvider.create({ connect: fake.connect })
        const config = { serviceAccountToken: VALID_TOKEN }
        assert.equal(await provider.fetchSecret({ config, params: ['op://Prod/Stripe/api-key'] }), 'sk_live_1')
        assert.equal(fake.tokens.length, 2)
    })

    it('reports a missing secret as SECRET_MANAGER_GET_SECRET_FAILED with the reference', async () => {
        const fake = fakeSdk({ secrets: {} })
        const provider = onePasswordProvider.create({ connect: fake.connect })
        const error = await assertPluginError({
            work: provider.fetchSecret({ config: { serviceAccountToken: VALID_TOKEN }, params: ['op://Prod/Missing/field'] }),
            code: 'SECRET_MANAGER_GET_SECRET_FAILED',
            message: /op:\/\/Prod\/Missing\/field: no item matched/,
        })
        assert.deepEqual(error.params, { provider: 'onepassword', request: { path: 'op://Prod/Missing/field' } })
    })

    it('rejects a reference that is not op://vault/item/field before calling 1Password', async () => {
        const fake = fakeSdk({})
        const provider = onePasswordProvider.create({ connect: fake.connect })
        for (const reference of ['', 'Prod/Stripe/api-key', 'op://Prod/Stripe', 'op://a/b/c/d/e']) {
            await assertPluginError({ work: provider.fetchSecret({ config: { serviceAccountToken: VALID_TOKEN }, params: [reference] }), code: 'SECRET_MANAGER_GET_SECRET_FAILED', message: /must look like op:\/\// })
        }
        assert.equal(fake.tokens.length, 0)
    })

    it('times out a 1Password call that never answers', async () => {
        const provider = onePasswordProvider.create({ connect: () => new Promise<OnePasswordClient>(() => undefined), timeoutMs: 20 })
        await assertPluginError({ work: provider.check({ config: { serviceAccountToken: VALID_TOKEN } }), code: 'SECRET_MANAGER_CONNECTION_FAILED', message: /timed out/ })
    })
})

function fakeSdk({ secrets = {}, connectError, listError, failFirstResolve = false }: { secrets?: Record<string, string>, connectError?: string, listError?: string, failFirstResolve?: boolean }): FakeSdk {
    const tokens: string[] = []
    const counters = { lists: 0, resolves: 0 }
    return {
        tokens,
        vaultLists: () => counters.lists,
        connect: async ({ token }) => {
            tokens.push(token)
            if (connectError !== undefined) {
                throw new Error(connectError)
            }
            return {
                secrets: {
                    resolve: async (reference) => {
                        counters.resolves += 1
                        if (failFirstResolve && counters.resolves === 1) {
                            throw new Error('authentication expired')
                        }
                        const value = secrets[reference]
                        if (value === undefined) {
                            throw new Error('no item matched the secret reference query')
                        }
                        return value
                    },
                },
                vaults: {
                    list: async () => {
                        counters.lists += 1
                        if (listError !== undefined) {
                            throw new Error(listError)
                        }
                        return [{ id: 'vault-1', title: 'Prod' }]
                    },
                },
            }
        },
    }
}

async function assertPluginError({ work, code, message }: { work: Promise<unknown>, code: string, message: RegExp }): Promise<{ params: Record<string, unknown> }> {
    const outcome = await work.then(() => null, (error: unknown) => error)
    assert.ok(isPluginError(outcome), `expected a plugin error, got ${String(outcome)}`)
    assert.equal(outcome.code, code)
    assert.match(outcome.message, message)
    assert.equal(outcome.status, 400)
    return { params: outcome.params }
}

function makeToken({ signInAddress }: { signInAddress: string }): string {
    return `ops_${Buffer.from(JSON.stringify({ signInAddress, email: 'robot@1passwordserviceaccounts.com', secretKey: 'A3-TEST' })).toString('base64url')}`
}

const VALID_TOKEN = makeToken({ signInAddress: 'my.1password.com' })

type FakeSdk = {
    tokens: string[]
    vaultLists: () => number
    connect: (params: { token: string }) => Promise<OnePasswordClient>
}
