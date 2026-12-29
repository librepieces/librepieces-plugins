#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const watch = process.argv.includes('--watch')
const only = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
const pluginsDir = path.join(ROOT, 'plugins')
const plugins = fs.readdirSync(pluginsDir).filter((name) => only.length === 0 || only.includes(name))

for (const name of plugins) {
    const dir = path.join(pluginsDir, name)
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const manifest = pkg.librepieces
    if (!manifest || manifest.id !== name) {
        throw new Error(`plugins/${name}/package.json needs "librepieces.id": "${name}"`)
    }
    const builds = []
    const hooksFile = path.join(dir, 'build.plugins.mjs')
    const serverPlugins = fs.existsSync(hooksFile) ? (await import(pathToFileURL(hooksFile).href)).default : []
    if (manifest.server) {
        builds.push({
            entryPoints: [path.join(dir, 'src', 'server.ts')],
            outfile: path.join(dir, manifest.server),
            platform: 'node',
            format: 'cjs',
            target: 'node22',
            plugins: serverPlugins,
        })
    }
    if (manifest.web) {
        builds.push({
            entryPoints: [path.join(dir, 'src', 'web.tsx')],
            outfile: path.join(dir, manifest.web),
            platform: 'browser',
            format: 'esm',
            target: 'es2022',
            jsx: 'automatic',
            external: ['react', 'react-dom', 'react/jsx-runtime'],
        })
    }
    for (const options of builds) {
        const config = { ...options, bundle: true, minify: !watch, sourcemap: false, legalComments: 'none', logLevel: 'info' }
        if (watch) {
            const context = await esbuild.context(config)
            await context.watch()
        }
        else {
            await esbuild.build(config)
        }
    }
}
