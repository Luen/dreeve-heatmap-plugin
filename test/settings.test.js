import assert from 'node:assert/strict'
import test from 'node:test'

import '../src/settings.js'

const {
    STORAGE_KEYS,
    DEFAULT_SETTINGS,
    isValidEndpoint,
    normalizeSportTypes,
    validateRouteStyle,
} = globalThis.DreeveSettings

test('retains existing synced keys and restores defaults for missing settings', () => {
    const legacy = { routesEndpoint: 'http://localhost:8000', lineWidth: 4 }
    const restored = { ...DEFAULT_SETTINGS, ...legacy }

    assert.equal(restored[STORAGE_KEYS.endpoint], legacy.routesEndpoint)
    assert.equal(restored[STORAGE_KEYS.lineWidth], 4)
    assert.equal(restored[STORAGE_KEYS.lineColor], '#ff4500')
    assert.equal(restored[STORAGE_KEYS.showTiles], true)
    assert.deepEqual(restored[STORAGE_KEYS.sportTypes], [])
})

test('accepts only HTTP and HTTPS endpoint URLs', () => {
    for (const endpoint of [
        'https://example.test/routes',
        'http://localhost:8000',
    ]) {
        assert.equal(isValidEndpoint(endpoint), true)
    }
    for (const endpoint of [
        '',
        '/routes',
        'file:///routes',
        'javascript:void(0)',
    ]) {
        assert.equal(isValidEndpoint(endpoint), false)
    }
})

test('normalizes sport categories in selection order', () => {
    assert.deepEqual(normalizeSportTypes(undefined), [])
    assert.deepEqual(normalizeSportTypes('Ride'), [])
    assert.deepEqual(
        normalizeSportTypes([' Ride ', 'Run', 'Ride', null, 'Walk']),
        ['Ride', 'Walk'],
    )
})

test('route style accepts the limits and rejects invalid values', () => {
    const minimum = { lineColor: '#FF4500', lineOpacity: 0.05, lineWidth: 1 }
    assert.doesNotThrow(() => validateRouteStyle(minimum))
    assert.doesNotThrow(() =>
        validateRouteStyle({ ...minimum, lineOpacity: 1, lineWidth: 12 }),
    )
    assert.throws(
        () => validateRouteStyle({ ...minimum, lineColor: 'red' }),
        /hex/,
    )
    assert.throws(
        () => validateRouteStyle({ ...minimum, lineOpacity: NaN }),
        /Opacity/,
    )
    assert.throws(
        () => validateRouteStyle({ ...minimum, lineWidth: 13 }),
        /Width/,
    )
})
