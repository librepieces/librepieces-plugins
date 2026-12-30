import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const CORE_FILE = /@1password[\\/]sdk-core[\\/]nodejs[\\/]core\.js$/
const WASM_LOADER = /const path = require\('path'\)\.join\(__dirname, 'core_bg\.wasm'\);\s*const bytes = require\('fs'\)\.readFileSync\(path\);/

const inlineOnePasswordWasm = {
    name: 'inline-1password-wasm',
    setup(build) {
        build.onLoad({ filter: CORE_FILE }, async (args) => {
            const source = await fs.promises.readFile(args.path, 'utf8')
            if (!WASM_LOADER.test(source)) {
                throw new Error(`${args.path}: the WebAssembly loader of @1password/sdk-core changed, update build.plugins.mjs`)
            }
            const wasm = await fs.promises.readFile(path.join(path.dirname(args.path), 'core_bg.wasm'))
            const packed = zlib.gzipSync(wasm, { level: 9 }).toString('base64')
            const loader = `const bytes = require('zlib').gunzipSync(Buffer.from(${JSON.stringify(packed)}, 'base64'));`
            return { contents: source.replace(WASM_LOADER, () => loader), loader: 'js' }
        })
    },
}

export default [inlineOnePasswordWasm]
