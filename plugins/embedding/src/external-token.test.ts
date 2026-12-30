import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { externalToken } from './external-token'

describe('external token piece set claims', () => {
    it('reads the piece set key of a v4 token', () => {
        assert.equal(externalToken.parseClaims({ payload: base({ version: 'v4', pieceSet: 'premium' }) }).pieceSetKey, 'premium')
    })

    it('uses the first tag of a v3 ALLOWED token as the piece set key', () => {
        assert.equal(externalToken.parseClaims({ payload: base({ version: 'v3', piecesFilterType: 'ALLOWED', piecesTags: ['free', 'pro'] }) }).pieceSetKey, 'free')
    })

    it('falls back to the default set for a v3 ALLOWED token without tags', () => {
        assert.equal(externalToken.parseClaims({ payload: base({ version: 'v3', piecesFilterType: 'ALLOWED', piecesTags: [] }) }).pieceSetKey, null)
    })

    it('falls back to the default set for a v3 NONE token', () => {
        assert.equal(externalToken.parseClaims({ payload: base({ version: 'v3', piecesFilterType: 'NONE' }) }).pieceSetKey, null)
    })

    it('leaves the project piece set alone when the token has no piece claims', () => {
        assert.equal(externalToken.parseClaims({ payload: base({ version: 'v3' }) }).pieceSetKey, undefined)
    })

    it('ignores the v3 claims on a v4 token', () => {
        assert.equal(externalToken.parseClaims({ payload: base({ version: 'v4', piecesFilterType: 'ALLOWED', piecesTags: ['free'] }) }).pieceSetKey, undefined)
    })

    it('refuses an unknown piecesFilterType', () => {
        assert.throws(() => externalToken.parseClaims({ payload: base({ version: 'v3', piecesFilterType: 'BLOCKED' }) }))
    })

    it('refuses piecesTags that is not an array', () => {
        assert.throws(() => externalToken.parseClaims({ payload: base({ version: 'v3', piecesFilterType: 'ALLOWED', piecesTags: 'free' }) }))
    })
})

function base(extra: Record<string, unknown>): Record<string, unknown> {
    return { externalUserId: 'user-1', externalProjectId: 'project-1', firstName: 'Ada', lastName: 'Lovelace', role: 'EDITOR', exp: 4102444800, ...extra }
}
