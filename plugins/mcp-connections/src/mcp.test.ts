import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mcp } from './mcp'

test('reads a JSON answer', () => {
    const response = mcp.parseBody({ contentType: 'application/json', text: '{"jsonrpc":"2.0","id":3,"result":{"ok":true}}', id: 3 })
    assert.deepEqual(response?.result, { ok: true })
})

test('reads the matching answer from an event stream', () => {
    const text = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"tools":[]}}\n\n'
    const response = mcp.parseBody({ contentType: 'text/event-stream', text, id: 7 })
    assert.deepEqual(response?.result, { tools: [] })
})

test('ignores answers to other requests', () => {
    assert.equal(mcp.parseBody({ contentType: 'application/json', text: '{"jsonrpc":"2.0","id":1,"result":{}}', id: 2 }), null)
    assert.equal(mcp.parseBody({ contentType: 'application/json', text: 'not json', id: 1 }), null)
})

test('an agent only gets operations that are enabled and granted', () => {
    const allowed = mcp.allowedTools({ enabled: ['read', 'write'], granted: ['write', 'delete'] })
    assert.deepEqual([...allowed], ['write'])
    const tools = mcp.filterTools({ tools: [{ name: 'read' }, { name: 'write' }, { name: 'delete' }, 'junk'], allowed })
    assert.deepEqual(tools, [{ name: 'write' }])
})

test('auth becomes headers, and the summary keeps no secret', () => {
    assert.deepEqual(mcp.authHeaders({ auth: { kind: 'bearer', token: 's3cret' } }), { authorization: 'Bearer s3cret' })
    assert.deepEqual(mcp.authHeaders({ auth: { kind: 'headers', headers: { 'X-Api-Key': 'k' } } }), { 'x-api-key': 'k' })
    assert.deepEqual(mcp.authSummary({ auth: { kind: 'headers', headers: { 'X-Api-Key': 'k' } } }), { kind: 'headers', headerNames: ['X-Api-Key'] })
    assert.equal(JSON.stringify(mcp.authSummary({ auth: { kind: 'bearer', token: 's3cret' } })).includes('s3cret'), false)
})

test('recognises its own proxy URLs only', () => {
    assert.equal(mcp.grantIdOf({ serverUrl: 'https://lp.example.com/api/v1/plugins/mcp-connections/mcp/abc_123' }), 'abc_123')
    assert.equal(mcp.grantIdOf({ serverUrl: 'https://lp.example.com/api/v1/plugins/remote-browser/mcp/abc' }), null)
    assert.equal(mcp.grantIdOf({ serverUrl: 'https://lp.example.com/api/v1/plugins/mcp-connections/mcp/abc/extra' }), null)
    assert.equal(mcp.proxyPath({ grantId: 'g1' }), 'api/v1/plugins/mcp-connections/mcp/g1')
})
