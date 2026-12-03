import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'

test('a failed tile load retries while a successful empty layer stays loaded', async () => {
    const commands = []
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
    let apply
    let tileFetches = 0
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
                onChanged: { addListener() {} },
                sync: { get: (defaults, callback) => callback(defaults) },
            },
            runtime: {
                getURL: (path) => path,
                onMessage: {
                    addListener(fn) {
                        apply ??= fn
                    },
                },
                sendMessage({ type }, reply) {
                    if (type === 'FETCH_ROUTES_JSON') {
                        reply({
                            ok: true,
                            data: [
                                {
                                    id: 'activity-1',
                                    coordinates: [
                                        [1, 2],
                                        [3, 4],
                                    ],
                                },
                            ],
                        })
                        return
                    }
                    tileFetches += 1
                    reply(
                        tileFetches === 1
                            ? {
                                  ok: false,
                                  error: 'Fixture temporarily unavailable.',
                              }
                            : { ok: true, data: {} },
                    )
                },
            },
        },
    })
    for (const name of ['settings', 'route-normalize', 'content-script']) {
        const path = new URL(`../src/${name}.js`, import.meta.url)
        if (name !== 'settings' || existsSync(path)) {
            runInContext(readFileSync(path, 'utf8'), context)
        }
    }

    const request = () =>
        new Promise((reply) =>
            apply(
                {
                    type: 'APPLY_OVERLAY',
                    endpoint:
                        'https://dreeve.example/api/internal/heatmap/routes',
                    enabled: true,
                },
                {},
                reply,
            ),
        )
    const partial = await request()
    assert.equal(partial.routeCount, 1)
    assert.match(partial.tilesWarning, /temporarily unavailable/)
    const recovered = await request()
    assert.equal(recovered.routeCount, 1)
    assert.equal(recovered.tileCount, 0)
    assert.equal(recovered.tilesWarning, '')
    await request()
    assert.equal(tileFetches, 2)
    assert.deepEqual(
        commands.map(({ action }) => action),
        ['apply', 'apply'],
    )
})
