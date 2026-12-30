import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PlatformOAuth2TokenRequest } from '@librepieces/plugin-sdk/server'
import { oauthToken } from './token'

test('authorization code in the body', () => {
    const { form, headers } = oauthToken.buildTokenRequest({ request: codeRequest({ authorizationMethod: 'BODY' }), clientSecret: 'shh' })
    assert.deepEqual(form, {
        grant_type: 'authorization_code',
        code: 'the-code',
        redirect_uri: 'https://lp.example/redirect',
        code_verifier: 'verifier',
        client_id: 'client',
        client_secret: 'shh',
    })
    assert.deepEqual(headers, { accept: 'application/json' })
})

test('refresh with basic authorization keeps the secret out of the body', () => {
    const { form, headers } = oauthToken.buildTokenRequest({
        request: { ...codeRequest({ authorizationMethod: 'HEADER' }), resource: 'https://api.example', grant: { type: 'refresh_token', refreshToken: 'r1' } },
        clientSecret: 'shh',
    })
    assert.deepEqual(form, { grant_type: 'refresh_token', refresh_token: 'r1', resource: 'https://api.example' })
    assert.equal(headers.authorization, `Basic ${Buffer.from('client:shh').toString('base64')}`)
})

test('a JSON token is accepted', () => {
    const result = oauthToken.readTokenResponse({ status: 200, text: '{"access_token":"a","refresh_token":"r","expires_in":3600}' })
    assert.deepEqual(result, { ok: true, token: { access_token: 'a', refresh_token: 'r', expires_in: 3600 } })
})

test('a form encoded token is accepted', () => {
    const result = oauthToken.readTokenResponse({ status: 200, text: 'access_token=a&scope=repo&token_type=bearer' })
    assert.deepEqual(result, { ok: true, token: { access_token: 'a', scope: 'repo', token_type: 'bearer' } })
})

test('an error in a 200 response is a failure', () => {
    const result = oauthToken.readTokenResponse({ status: 200, text: '{"error":"bad_verification_code","error_description":"expired"}' })
    assert.deepEqual(result, { ok: false, status: 400, error: 'bad_verification_code', description: 'expired' })
})

test('invalid_grant keeps its code', () => {
    const result = oauthToken.readTokenResponse({ status: 400, text: '{"error":"invalid_grant"}' })
    assert.deepEqual(result, { ok: false, status: 400, error: 'invalid_grant', description: null })
})

test('a response without an access token is a failure', () => {
    const result = oauthToken.readTokenResponse({ status: 200, text: '<html></html>' })
    assert.equal(result.ok, false)
})

function codeRequest({ authorizationMethod }: { authorizationMethod: 'BODY' | 'HEADER' }): PlatformOAuth2TokenRequest {
    return {
        platformId: 'p1',
        pieceName: '@activepieces/piece-example',
        clientId: 'client',
        tokenUrl: 'https://auth.example/token',
        authorizationMethod,
        resource: null,
        grant: { type: 'authorization_code', code: 'the-code', redirectUrl: 'https://lp.example/redirect', codeVerifier: 'verifier' },
    }
}
