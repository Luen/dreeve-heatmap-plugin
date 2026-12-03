import assert from 'node:assert/strict'
import test from 'node:test'

test('the fetch deadline covers headers and body, with no incomplete cache writes', async (t) => {
    let listener
    const writes = []
    const stub = { addListener() {} }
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
            session: {
                get: async () => ({}),
                set: async (entry) => {
                    writes.push(entry)
                },
            },
        },
    }
    t.after(() => {
        delete globalThis.chrome
    })
    await import('../src/background.js')

    let deadline
    t.mock.method(AbortSignal, 'timeout', (duration) => {
        assert.equal(duration, 60000)
        deadline = new AbortController()
        return deadline.signal
    })
    const abort = () =>
        deadline.abort(new DOMException('Timed out', 'TimeoutError'))
    const request = (forceRefresh) =>
        new Promise((reply) =>
            listener(
                {
                    type: 'FETCH_ROUTES_JSON',
                    endpoint:
                        'https://dreeve.example/api/internal/heatmap/routes',
                    forceRefresh,
                },
                {},
                reply,
            ),
        )

    let phase = 'headers'
    const data = [{ id: 'activity-1' }]
    t.mock.method(globalThis, 'fetch', async (_url, { signal, headers }) => {
        assert.equal(signal, deadline.signal)
        if (phase === 'headers') {
            abort()
            signal.throwIfAborted()
        }
        if (phase === 'body') {
            return new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('[{'))
                        signal.addEventListener(
                            'abort',
                            () => controller.error(signal.reason),
                            { once: true },
                        )
                        queueMicrotask(abort)
                    },
                }),
            )
        }
        if (phase === 'revalidate') {
            assert.equal(headers['If-None-Match'], '"fixture"')
            return new Response(null, { status: 304 })
        }
        return Response.json(data, { headers: { ETag: '"fixture"' } })
    })

    assert.deepEqual(await request(true), {
        ok: false,
        error: 'Heatmap request timed out.',
    })
    phase = 'body'
    assert.deepEqual(await request(true), {
        ok: false,
        error: 'Heatmap request timed out.',
    })
    assert.equal(writes.length, 0)

    phase = 'success'
    assert.deepEqual(await request(true), { ok: true, data, fromCache: false })
    assert.equal(writes.length, 1)
    const later = Date.now() + 21 * 60 * 1000
    t.mock.method(Date, 'now', () => later)
    phase = 'revalidate'
    assert.deepEqual(await request(false), { ok: true, data, fromCache: true })
})
