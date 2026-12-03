import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'

const routeNormalizer = readFileSync(
    new URL('../src/route-normalize.js', import.meta.url),
    'utf8',
)
const contentScript = readFileSync(
    new URL('../src/content-script.js', import.meta.url),
    'utf8',
)
const endpoint = 'https://dreeve.example/api/internal/heatmap/routes'

function harness() {
    const listeners = []
    const commands = []
    const waiters = new Map()
    let onStorageChange
    const window = new EventTarget()
    window.location = new URL('https://gpx.studio')
    window.setTimeout = setTimeout
    window.addEventListener('STRAVA_OVERLAY_REQUEST', ({ detail }) => {
        commands.push(detail)
        window.dispatchEvent(
            new CustomEvent('STRAVA_OVERLAY_RESPONSE', {
                detail: { requestId: detail.requestId, ok: true },
            }),
        )
    })

    const context = createContext({
        window,
        URL,
        CustomEvent,
        clearTimeout,
        document: {
            createElement: () => ({ remove() {} }),
            documentElement: { appendChild() {} },
        },
        chrome: {
            storage: {
                sync: {
                    get: (defaults, callback) =>
                        callback({ ...defaults, showTiles: false }),
                },
                onChanged: {
                    addListener: (fn) => {
                        onStorageChange = fn
                    },
                },
            },
            runtime: {
                getURL: (path) => path,
                onMessage: { addListener: (fn) => listeners.push(fn) },
                sendMessage: ({ endpoint }, answer) =>
                    waiters.get(endpoint)(answer),
            },
        },
    })
    const settings = new URL('../src/settings.js', import.meta.url)
    if (existsSync(settings)) {
        runInContext(readFileSync(settings, 'utf8'), context)
    }
    runInContext(routeNormalizer, context)
    runInContext(contentScript, context)

    const send = (message) =>
        new Promise((reply) => {
            for (const listener of listeners) {
                if (listener(message, {}, reply) !== undefined) {
                    break
                }
            }
        })
    return {
        commands,
        send,
        optOut() {
            onStorageChange(
                {
                    siteEnabledByOrigin: {
                        newValue: { 'https://gpx.studio': false },
                    },
                },
                'sync',
            )
        },
        apply(url, enabled = true) {
            return send({ type: 'APPLY_OVERLAY', endpoint: url, enabled })
        },
        pending(url) {
            return new Promise((resolve) => {
                waiters.set(url, (answer) => {
                    resolve((id) =>
                        answer(
                            id
                                ? {
                                      ok: true,
                                      data: [
                                          {
                                              id,
                                              coordinates: [
                                                  [1, 2],
                                                  [3, 4],
                                              ],
                                          },
                                      ],
                                  }
                                : { ok: false, error: 'Old request failed' },
                        ),
                    )
                })
            })
        },
    }
}

test('a slow Enable never redraws after Disable', async () => {
    const overlay = harness()
    const started = overlay.pending(endpoint)
    const original = overlay.apply(endpoint)
    const finish = await started
    assert.equal((await overlay.apply(endpoint, false)).ok, true)
    finish('old')
    assert.equal((await original).ok, false)
    assert.deepEqual(
        overlay.commands.map(({ action }) => action),
        ['disable'],
    )
    assert.equal(
        (await overlay.send({ type: 'GET_OVERLAY_STATUS' })).active,
        false,
    )
})

test('an older endpoint error does not replace a newer success', async () => {
    const overlay = harness()
    const otherEndpoint = endpoint + '?new=1'
    const originalStarted = overlay.pending(endpoint)
    const newerStarted = overlay.pending(otherEndpoint)
    const original = overlay.apply(endpoint)
    const finishOriginal = await originalStarted
    const newer = overlay.apply(otherEndpoint)
    const finishNewer = await newerStarted
    finishNewer('new')
    assert.equal((await newer).ok, true)
    finishOriginal()
    assert.equal((await original).ok, false)
    assert.deepEqual(
        overlay.commands.map(({ action }) => action),
        ['apply'],
    )
    const status = await overlay.send({ type: 'GET_OVERLAY_STATUS' })
    assert.equal(status.active, true)
    assert.equal(status.error, '')
})

test('opting out from another tab cancels an in-flight load for this site', async () => {
    const overlay = harness()
    const started = overlay.pending(endpoint)
    const original = overlay.apply(endpoint)
    const finish = await started
    overlay.optOut()
    finish('old')
    assert.equal((await original).ok, false)
    assert.deepEqual(
        overlay.commands.map(({ action }) => action),
        ['disable'],
    )
})
