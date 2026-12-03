import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout } from 'node:timers'

test('only Dreeve heatmap paths use the browser session', async (t) => {
    let listener
    t.mock.method(globalThis, 'setTimeout', (handler, delay) =>
        setTimeout(handler, delay).unref(),
    )
    const stub = { addListener() {} }
    const fixture = t.mock.method(
        globalThis,
        'fetch',
        async (_endpoint, { credentials }) => {
            // Model the browser's cookie jar and a Dreeve server behind a login.
            const cookie = credentials === 'include' ? 'session=fixture' : ''
            return cookie
                ? Response.json([])
                : new Response(null, {
                      status: 401,
                      statusText: 'Unauthorized',
                  })
        },
    )
    globalThis.chrome = {
        runtime: {
            onMessage: {
                addListener: (handler) => {
                    listener = handler
                },
            },
            onInstalled: stub,
            onStartup: stub,
        },
        storage: {
            onChanged: stub,
            session: { get: async () => ({}), set: async () => {} },
        },
    }
    t.after(() => {
        delete globalThis.chrome
    })
    await import('../src/background.js')

    const request = (type, path) =>
        new Promise((reply) =>
            listener(
                {
                    type,
                    endpoint: 'https://private.example' + path,
                    forceRefresh: true,
                },
                {},
                reply,
            ),
        )
    assert.equal(
        (await request('FETCH_ROUTES_JSON', '/api/internal/heatmap/routes')).ok,
        true,
    )
    assert.equal(
        (
            await request(
                'FETCH_TILES_JSON',
                '/api/internal/heatmap/tiles?fixture=1',
            )
        ).ok,
        true,
    )
    assert.equal(
        (await request('FETCH_TILES_JSON', '/other')).error,
        'Endpoint returned 401 Unauthorized.',
    )

    fixture.mock.mockImplementation(
        async () =>
            new Response(null, { status: 403, statusText: 'Forbidden' }),
    )
    const denied = await request(
        'FETCH_TILES_JSON',
        '/api/internal/heatmap/tiles',
    )
    assert.match(
        denied.error,
        /403 Forbidden.*sign in using the same Chrome profile/,
    )
})
