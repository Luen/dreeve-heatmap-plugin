import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'

const popup = readFileSync(
    new URL('../src/popup/popup.js', import.meta.url),
    'utf8',
)
const start = popup.indexOf('async function persistAndMaybeApply')
const end = popup.indexOf("toggleButton.addEventListener('click'", start)
const endpoint = 'https://dreeve.example/api/internal/heatmap/routes'

test('changing sports applies the overlay without forcing a full download', async () => {
    const settings = {
        routesEndpoint: endpoint,
        sportTypes: ['Ride'],
        overlayEnabled: true,
    }
    const endpointInput = { value: endpoint }
    const requests = []
    const context = createContext({
        STORAGE_KEYS: { endpoint: 'routesEndpoint', enabled: 'overlayEnabled' },
        getSettings: async () => ({ ...settings }),
        getActiveTab: async () => ({ id: 1, url: 'https://gpx.studio' }),
        tabOrigin: (url) => url,
        isSiteEnabledForOrigin: () => true,
        readStyleAndFilterForActiveTab: async () => ({ sportTypes: ['Walk'] }),
        endpointInput,
        isValidEndpoint: (value) => value.startsWith('https://'),
        saveSettings: async (partial) => Object.assign(settings, partial),
        sendApplyToTab: async (_tab, url, enabled, forceRefresh) => {
            requests.push({ url, enabled, forceRefresh })
            return { ok: true }
        },
        setStatus() {},
        formatOverlayCounts: () => '',
    })
    const persist = runInContext(
        'let persistInFlight = null;\n' +
            popup.slice(start, end) +
            '\npersistAndMaybeApply',
        context,
    )
    await persist()
    assert.deepEqual(settings.sportTypes, ['Walk'])
    assert.deepEqual(requests[0], {
        url: endpoint,
        enabled: true,
        forceRefresh: false,
    })
    endpointInput.value = endpoint + '?new=1'
    await persist({ includeEndpoint: true })
    assert.deepEqual(requests[1], {
        url: endpoint + '?new=1',
        enabled: true,
        forceRefresh: true,
    })
})
