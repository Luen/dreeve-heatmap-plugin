import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const bridge = readFileSync(
    new URL('../src/page-bridge.js', import.meta.url),
    'utf8',
)
const candidates = [
    { id: 'western-edge', point: -179 },
    { id: 'eastern-edge', point: 179 },
    { id: 'middle', point: 0 },
]

function render(west, east) {
    const sources = new Map()
    const layers = new Map()
    const window = new EventTarget()
    window.map = {
        addSource: (id, source) => sources.set(id, source),
        getSource: (id) => sources.get(id),
        removeSource: (id) => sources.delete(id),
        addLayer: (layer) => layers.set(layer.id, layer),
        getLayer: (id) => layers.get(id),
        removeLayer: (id) => layers.delete(id),
        getZoom: () => 13,
        on() {},
        off() {},
        setLayoutProperty() {},
        setPaintProperty() {},
        getCanvas: () => ({ style: {} }),
        getBounds: () => ({
            getWest: () => west,
            getEast: () => east,
            getSouth: () => -1,
            getNorth: () => 1,
        }),
    }
    runInNewContext(bridge, {
        window,
        CustomEvent,
        DreeveExplorerTiles: {
            clusters: () => ({
                clusterTiles: new Set(),
                maxCluster: new Set(),
            }),
            maxSquare: () => null,
            tileBounds: (tile) => [
                [0, candidates[tile].point],
                [0.1, candidates[tile].point + 0.1],
            ],
        },
    })
    let result
    window.addEventListener('STRAVA_OVERLAY_RESPONSE', ({ detail }) => {
        result = detail
    })
    window.dispatchEvent(
        new CustomEvent('STRAVA_OVERLAY_REQUEST', {
            detail: {
                requestId: 'fixture',
                action: 'apply',
                routes: candidates.map(({ id, point }) => ({
                    id,
                    points: [
                        [point, 0],
                        [point + 0.1, 0.1],
                    ],
                })),
                tileIds: [0, 1, 2],
                showRoutes: true,
                showTiles: true,
            },
        }),
    )
    assert.equal(result.ok, true, result.error)
    const routes = sources.get('strava-routes-source').data.features
    const tiles = sources.get('strava-tiles-source').data.features
    return {
        routes: Array.from(routes, ({ id }) => id),
        tiles: Array.from(
            tiles,
            ({ geometry }) => geometry.coordinates[0][0][0],
        ),
    }
}

test('culls routes and tiles across the antimeridian in both directions', () => {
    const expected = {
        routes: ['western-edge', 'eastern-edge'],
        tiles: [-179, 179],
    }
    assert.deepEqual(render(178, 184), expected)
    assert.deepEqual(render(-184, -178), expected)
    assert.deepEqual(render(178, -178), expected)
})

test('ordinary culling stays selective and world copies do not duplicate features', () => {
    assert.deepEqual(render(-3, 3), { routes: ['middle'], tiles: [0] })
    assert.deepEqual(render(357, 363), { routes: ['middle'], tiles: [0] })
    assert.deepEqual(render(-360, 360), {
        routes: ['western-edge', 'eastern-edge', 'middle'],
        tiles: [-179, 179, 0],
    })
})
