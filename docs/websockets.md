# WebSockets between a plugin page and its server

SDK 0.4 lets a plugin's web page open a WebSocket to the plugin's own server half. The host only handles the
plumbing: the upgrade, the sign-in check and the route's access rule. What travels over the socket, and what the
server does with it, is up to the plugin. Use it for anything that needs the browser and the plugin to talk both
ways: a remote screen, live logs, a terminal, progress events.

Declare `"sdk": "^0.4.0"` in the plugin's `package.json` to use it.

## How a connection opens

1. The page calls `api.websocket(path)`. The browser opens `wss://<host>/api/v1/plugins/<id><path>`.
2. The host accepts the upgrade and waits for one message: `{ "type": "auth", "token": "<session token>" }`. The
   web SDK sends it for you. The token never goes in the URL, so it does not end up in proxy logs.
3. The host verifies the token, checks the route's `access`, answers `{ "type": "ready" }` and calls the route's
   `handler`. `api.websocket` resolves with the open `WebSocket` at that point.
4. Every message after that belongs to the plugin, in both directions, text or binary.

The connection is one browser tab to one API process. Nothing is broadcast, and closing the tab closes the socket.
With several API replicas, the replica that took the upgrade runs the handler, so no Redis is involved.

## Server

```ts
ctx.http.websocket({
    path: '/sessions/:sessionId/screen',
    access: { project: { from: { query: 'projectId' }, permission: 'WRITE_FLOW' } },
    maxMessageBytes: 4 * 1024 * 1024,
    handler: async ({ socket, request }) => {
        // request.principal is the signed-in user; request.params.sessionId, request.query.projectId
        socket.onMessage((message) => { /* { kind: 'text', text } or { kind: 'binary', data: Uint8Array } */ })
        socket.onClose(({ code, reason }) => { /* clean up */ })
        await socket.send('hello')
    },
})
```

- `path` is mounted under `/api/v1/plugins/<id>`. `:name` segments become `request.params`.
- `access` is `'platform-admin'`, `'platform-user'` or `{ project: { permission?, from } }`, where `from` is
  `{ param }` or `{ query }`. It is checked the same way as `http.route`. There is no public websocket.
- `principals` is `['user']` by default; add `'api-key'` to accept API keys.
- `maxMessageBytes` caps one incoming message: 1 MiB by default, at most 16 MiB.
- `socket.send(data)` resolves once the data is written, so `await` it to respect backpressure. It does
  nothing once the socket is closed; check `socket.isOpen()` when that matters.
- `socket.pause()` and `socket.resume()` stop and restart reading from the browser.
- Messages that arrive before the handler calls `onMessage` are queued, not lost.
- If the handler throws, the host logs it and closes the socket with code 1011.
- The host pings every 30 s and drops a peer that does not answer, and closes every socket when the server stops.

Close codes the host uses before your handler runs: `4401` (no or bad token, or no auth message in 10 s) and
`4403` (access denied).

## Web

```ts
const socket = await api.websocket('/sessions/abc/screen', { query: { projectId } })
socket.addEventListener('message', (event) => { /* event.data is a string or an ArrayBuffer */ })
socket.send(JSON.stringify({ type: 'resize', width: 1280, height: 720 }))
```

- `binaryType` is `'arraybuffer'` by default.
- Attach your listeners right after the promise resolves. Messages the server sends before you attach them
  are delivered to nobody.
- On failure the promise rejects with an `Error` carrying `closeCode` (`4401`, `4403`, `4408` for a handshake
  timeout, or the server's own code). The default handshake timeout is 15 s (`timeoutMs`).
- Reconnecting is up to the page: call `api.websocket` again.

## Example: a remote screen over noVNC

The plugin bridges the browser to a VNC server over TCP, which is what websockify would do. The container that
runs the screen only needs VNC listening; it is never exposed to the browser.

Server:

```ts
import net from 'node:net'

ctx.http.websocket({
    path: '/sessions/:sessionId/vnc',
    access: { project: { from: { query: 'projectId' } } },
    maxMessageBytes: 4 * 1024 * 1024,
    handler: async ({ socket, request }) => {
        const target = await findScreen({ sessionId: request.params.sessionId, projectId: request.principal.projectId })
        if (target === null) {
            socket.close({ code: 4404, reason: 'Unknown session' })
            return
        }
        const vnc = net.connect({ host: target.host, port: target.port })
        vnc.on('data', (chunk) => {
            vnc.pause()
            socket.send(chunk).then(() => vnc.resume()).catch(() => vnc.destroy())
        })
        vnc.on('close', () => socket.close())
        vnc.on('error', () => socket.close({ code: 1011, reason: 'Screen unavailable' }))
        socket.onMessage((message) => {
            if (message.kind === 'binary') {
                vnc.write(message.data)
            }
        })
        socket.onClose(() => vnc.destroy())
    },
})
```

Web, with `@novnc/novnc` bundled into the plugin's `web.js`. noVNC 1.3 and later take an open `WebSocket`
in place of a URL:

```tsx
import RFB from '@novnc/novnc/lib/rfb'

const socket = await api.websocket(`/sessions/${sessionId}/vnc`, { query: { projectId } })
const rfb = new RFB(containerElement, socket)
// on unmount: rfb.disconnect()
```

The plugin decides which hosts it may connect to. The host's SSRF filter covers `ctx.outbound`, not a socket
the plugin opens itself, so keep the allowed targets in the plugin's own configuration (an environment variable
read through `ctx.host.env`), and resolve the target from the session on the server, never from the browser.

## Behind a reverse proxy

The proxy in front of LibrePieces must pass `Upgrade` and `Connection` for `/api/`. A setup that already serves
`/api/socket.io` usually covers it. Raise the proxy's idle timeout above 30 s, the host's ping interval.
