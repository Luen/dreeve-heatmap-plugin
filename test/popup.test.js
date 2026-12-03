import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'

const source = readFileSync(
    new URL('../src/popup/popup.js', import.meta.url),
    'utf8',
)
    .replace(/^import '\.\.\/settings\.js'\n/, '')
    .replace(/^import \{[\s\S]+?\} from '[^']+'\n/, '')

function deferred() {
    let resolve
    const promise = new Promise((done) => {
        resolve = done
    })
    return { promise, resolve }
}

test('popup queries the tab while settings load and announces a pending action', async () => {
    const settingsReady = deferred()
    const tabReady = deferred()
    const applyReady = deferred()
    const controlsReady = deferred()
    const tab = { id: 1, url: 'https://gpx.studio/' }
    const settings = {
        routesEndpoint: 'https://dreeve.example/api/internal/heatmap/routes',
        overlayEnabled: true,
    }
    let tabQueries = 0
    const elements = new Map()
    const element = () => {
        const attributes = new Map()
        const listeners = new Map()
        return {
            style: {},
            classList: { toggle() {} },
            value: '',
            listeners,
            getAttribute: (name) => attributes.get(name),
            setAttribute: (name, value) => attributes.set(name, value),
            removeAttribute: (name) => attributes.delete(name),
            addEventListener: (type, callback) => listeners.set(type, callback),
            querySelectorAll: () => [],
            querySelector: () => element(),
            appendChild() {},
        }
    }
    const context = createContext({
        URL,
        document: {
            createElement: element,
            getElementById(id) {
                if (!elements.has(id)) {
                    elements.set(id, element())
                }
                return elements.get(id)
            },
        },
        chrome: {
            runtime: { getManifest: () => ({ version: '0.6.1' }) },
            storage: {
                sync: { get: () => settingsReady.promise, set: async () => {} },
            },
            tabs: {
                query() {
                    tabQueries += 1
                    return tabReady.promise
                },
                sendMessage(_tabId, _message, _frame, callback) {
                    void applyReady.promise.then(callback)
                },
            },
            webNavigation: { getAllFrames: async () => [] },
        },
        performance: {
            mark(name) {
                if (name === 'dreeve:popup-controls-ready') {
                    controlsReady.resolve()
                }
            },
        },
        normalizeSiteEnabledMap: (value) => value || {},
        isBuiltInHost: () => true,
    })
    const sharedSettings = new URL('../src/settings.js', import.meta.url)
    if (existsSync(sharedSettings)) {
        runInContext(readFileSync(sharedSettings, 'utf8'), context)
    }
    runInContext(source, context)
    assert.equal(tabQueries, 1)
    settingsReady.resolve(settings)
    tabReady.resolve([tab])
    await controlsReady.promise

    const toggle = elements.get('toggle')
    const status = elements.get('status')
    const action = toggle.listeners.get('click')()
    assert.equal(toggle.getAttribute('aria-disabled'), 'true')
    assert.match(status.textContent, /Applying/)
    await toggle.listeners.get('click')()
    assert.equal(tabQueries, 2)
    applyReady.resolve({ ok: true })
    await action
    assert.equal(toggle.getAttribute('aria-disabled'), undefined)
    assert.equal(status.textContent, 'Overlay disabled.')
})
