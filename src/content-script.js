;(() => {
    if (globalThis.__DREEVE_HEATMAP_CONTENT_SCRIPT__) {
        return
    }
    globalThis.__DREEVE_HEATMAP_CONTENT_SCRIPT__ = true

    const STORAGE_KEYS = {
        endpoint: 'routesEndpoint',
        enabled: 'overlayEnabled',
        lineColor: 'lineColor',
        lineOpacity: 'lineOpacity',
        lineWidth: 'lineWidth',
        sportTypes: 'sportTypes',
        showRoutes: 'showRoutes',
        showTiles: 'showTiles',
        siteEnabledByOrigin: 'siteEnabledByOrigin',
    }

    const BUILT_IN_HOSTS = new Set([
        'gpx.studio',
        'studio.wanderstories.space',
        'www.openstreetmap.org',
    ])

    const CURRENT_ROUTES_PATH = '/api/internal/heatmap/routes'
    const CURRENT_TILES_PATH = '/api/internal/heatmap/tiles'

    const DEFAULT_SETTINGS = {
        [STORAGE_KEYS.endpoint]: '',
        [STORAGE_KEYS.enabled]: false,
        [STORAGE_KEYS.lineColor]: '#ff4500',
        [STORAGE_KEYS.lineOpacity]: 0.35,
        [STORAGE_KEYS.lineWidth]: 2,
        [STORAGE_KEYS.sportTypes]: [],
        [STORAGE_KEYS.showRoutes]: true,
        [STORAGE_KEYS.showTiles]: true,
        [STORAGE_KEYS.siteEnabledByOrigin]: {},
    }

    function normalizeSiteEnabledMap(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return {}
        }
        const normalized = {}
        for (const [origin, value] of Object.entries(raw)) {
            if (
                typeof origin === 'string' &&
                origin &&
                typeof value === 'boolean'
            ) {
                normalized[origin] = value
            }
        }
        return normalized
    }

    function isSiteEnabledForOrigin(origin, siteEnabledByOrigin) {
        if (!origin) {
            return false
        }
        const map = normalizeSiteEnabledMap(siteEnabledByOrigin)
        if (Object.prototype.hasOwnProperty.call(map, origin)) {
            return map[origin] === true
        }
        try {
            return BUILT_IN_HOSTS.has(new URL(origin).hostname)
        } catch {
            return false
        }
    }

    function currentPageOrigin() {
        try {
            return window.location.origin
        } catch {
            return ''
        }
    }

    function isCurrentSiteEnabled(settings) {
        return isSiteEnabledForOrigin(
            currentPageOrigin(),
            settings[STORAGE_KEYS.siteEnabledByOrigin],
        )
    }

    const OVERLAY_STATE = {
        active: false,
        lastError: '',
        routeCount: 0,
        tileCount: 0,
        endpoint: '',
        sportTypesKey: '',
        showRoutes: true,
        showTiles: true,
        routesLoaded: false,
        tilesLoaded: false,
        style: null,
        tilesWarning: '',
    }

    const BRIDGE_EVENT_REQUEST = 'STRAVA_OVERLAY_REQUEST'
    const BRIDGE_EVENT_RESPONSE = 'STRAVA_OVERLAY_RESPONSE'
    const BRIDGE_TIMEOUT_MS = 7000
    const BRIDGE_TIMEOUT_ID_MS = 20000
    const NORMALIZE_CHUNK_SIZE = 40
    const RouteNormalize = globalThis.DreeveRouteNormalize
    const SUPERSEDED_OVERLAY_REQUEST = Symbol()
    let latestOverlayRequest = 0
    let pendingBridgeMutations = 0
    let bridgeInjected = false
    /** @type {Promise<Worker | null> | null} */
    let normalizeWorkerPromise = null
    let normalizeWorkerFailed = false
    /** @type {Map<string, { resolve: (routes: unknown[]) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    const pendingNormalizeRequests = new Map()
    const NORMALIZE_WORKER_TIMEOUT_MS = 60000
    // Shared normalize logic first, then the worker's message handler.
    const NORMALIZE_WORKER_SOURCES = [
        'src/route-normalize.js',
        'src/normalize-routes-worker.js',
    ]

    function isOsmIdEditorPage() {
        try {
            // iD boots on /id (often inside the /edit page iframe)
            return (
                window.location.hostname === 'www.openstreetmap.org' &&
                window.location.pathname.startsWith('/id')
            )
        } catch {
            return false
        }
    }

    function getBridgeScriptPath() {
        return isOsmIdEditorPage()
            ? 'src/page-bridge-id.js'
            : 'src/page-bridge.js'
    }

    function getBridgeTimeoutMs() {
        return isOsmIdEditorPage() ? BRIDGE_TIMEOUT_ID_MS : BRIDGE_TIMEOUT_MS
    }

    function sportTypesKey(rawValue) {
        return [...RouteNormalize.parseSelectedCategories(rawValue)]
            .sort()
            .join(',')
    }

    function stylesEqual(a, b) {
        if (!a || !b) {
            return false
        }
        return (
            a.lineColor === b.lineColor &&
            a.lineOpacity === b.lineOpacity &&
            a.lineWidth === b.lineWidth
        )
    }

    function normalizeStyle(style = {}) {
        const color = String(
            style.lineColor || DEFAULT_SETTINGS[STORAGE_KEYS.lineColor],
        ).trim()
        const lineColor = /^#[0-9a-fA-F]{6}$/.test(color)
            ? color
            : DEFAULT_SETTINGS[STORAGE_KEYS.lineColor]

        const opacity = Number(style.lineOpacity)
        const lineOpacity = Number.isFinite(opacity)
            ? Math.max(0.05, Math.min(1, opacity))
            : DEFAULT_SETTINGS[STORAGE_KEYS.lineOpacity]

        const width = Number(style.lineWidth)
        const lineWidth = Number.isFinite(width)
            ? Math.max(1, Math.min(12, width))
            : DEFAULT_SETTINGS[STORAGE_KEYS.lineWidth]

        return { lineColor, lineOpacity, lineWidth }
    }

    function yieldToMain() {
        return new Promise((resolve) => {
            setTimeout(resolve, 0)
        })
    }

    function failNormalizeWorker(worker, reason) {
        normalizeWorkerFailed = true
        normalizeWorkerPromise = null
        try {
            worker?.terminate()
        } catch {
            // ignore
        }
        for (const [requestId, pending] of pendingNormalizeRequests) {
            clearTimeout(pending.timer)
            pending.reject(new Error(reason))
            pendingNormalizeRequests.delete(requestId)
        }
    }

    /**
     * Content scripts run with the page's origin, so `new Worker()` cannot load a
     * chrome-extension:// URL directly. Fetch the (web-accessible) worker source
     * and start it from a same-origin blob: URL instead. Pages whose CSP blocks
     * blob: workers fall back to main-thread normalization.
     */
    async function createNormalizeWorker() {
        const sources = await Promise.all(
            NORMALIZE_WORKER_SOURCES.map(async (path) => {
                const response = await fetch(chrome.runtime.getURL(path))
                if (!response.ok) {
                    throw new Error(`Worker source HTTP ${response.status}`)
                }
                return response.text()
            }),
        )
        const blobUrl = URL.createObjectURL(
            new Blob([sources.join('\n;\n')], { type: 'text/javascript' }),
        )
        const worker = new Worker(blobUrl)
        worker.addEventListener('message', (event) => {
            const data = event.data || {}
            const pending = pendingNormalizeRequests.get(data.requestId)
            if (!pending) {
                return
            }
            pendingNormalizeRequests.delete(data.requestId)
            clearTimeout(pending.timer)
            if (!data.ok) {
                pending.reject(
                    new Error(data.error || 'Worker normalize failed.'),
                )
                return
            }
            pending.resolve(Array.isArray(data.routes) ? data.routes : [])
        })
        worker.addEventListener('error', (event) => {
            event.preventDefault?.()
            failNormalizeWorker(worker, 'Normalize worker crashed.')
        })
        return worker
    }

    function getNormalizeWorker() {
        if (normalizeWorkerFailed) {
            return Promise.resolve(null)
        }
        if (!normalizeWorkerPromise) {
            normalizeWorkerPromise = createNormalizeWorker().catch(() => {
                normalizeWorkerFailed = true
                normalizeWorkerPromise = null
                return null
            })
        }
        return normalizeWorkerPromise
    }

    async function normalizeRoutesInWorker(payload, filters = {}) {
        const worker = await getNormalizeWorker()
        if (!worker || normalizeWorkerFailed) {
            throw new Error('Normalize worker unavailable.')
        }

        return new Promise((resolve, reject) => {
            const requestId = `norm-${Date.now()}-${Math.random().toString(16).slice(2)}`
            const timer = setTimeout(() => {
                if (pendingNormalizeRequests.delete(requestId)) {
                    reject(new Error('Normalize worker timed out.'))
                }
            }, NORMALIZE_WORKER_TIMEOUT_MS)
            pendingNormalizeRequests.set(requestId, { resolve, reject, timer })
            try {
                worker.postMessage({ requestId, payload, filters })
            } catch (error) {
                pendingNormalizeRequests.delete(requestId)
                clearTimeout(timer)
                reject(
                    error instanceof Error
                        ? error
                        : new Error('Failed to post to normalize worker.'),
                )
            }
        })
    }

    /**
     * Normalize API routes once into GeoJSON-ready [lng, lat] points.
     * Yields periodically so large payloads do not freeze the content script.
     */
    async function normalizeRoutesOnMainThread(payload, filters = {}) {
        RouteNormalize.assertRoutesPayload(payload)
        const includeSportType = RouteNormalize.createSportTypeFilter(
            filters.sportTypes,
        )
        const routes = []
        for (let index = 0; index < payload.length; index += 1) {
            if (index > 0 && index % NORMALIZE_CHUNK_SIZE === 0) {
                await yieldToMain()
            }
            const route = RouteNormalize.normalizeRouteItem(
                payload[index],
                includeSportType,
                filters.endpoint,
            )
            if (route) {
                routes.push(route)
            }
        }
        return routes
    }

    async function normalizeRoutes(payload, filters = {}) {
        try {
            return await normalizeRoutesInWorker(payload, filters)
        } catch {
            return normalizeRoutesOnMainThread(payload, filters)
        }
    }

    function injectPageScript(path) {
        const script = document.createElement('script')
        script.src = chrome.runtime.getURL(path)
        script.async = false
        ;(
            document.documentElement ||
            document.head ||
            document.body
        ).appendChild(script)
        script.remove()
    }

    function injectBridgeScript() {
        if (bridgeInjected) {
            return
        }
        bridgeInjected = true

        if (!isOsmIdEditorPage()) {
            injectPageScript('src/explorer-tiles.js')
        }
        injectPageScript(getBridgeScriptPath())
    }

    function deriveTilesEndpoint(routesEndpoint) {
        const endpoint = String(routesEndpoint || '').trim()
        if (!endpoint.includes(CURRENT_ROUTES_PATH)) {
            return null
        }
        return endpoint.split(CURRENT_ROUTES_PATH).join(CURRENT_TILES_PATH)
    }

    function toActivityTileKey(activityId) {
        const raw = String(activityId || '').trim()
        if (!raw) {
            return ''
        }
        if (raw.startsWith('activity-')) {
            return raw
        }
        const match = raw.match(/(\d+)/)
        return match ? `activity-${match[1]}` : raw
    }

    function collectTileIdsForRoutes(tilesPayload, routes) {
        if (!tilesPayload || typeof tilesPayload !== 'object') {
            return []
        }
        const visited = new Set()
        for (const route of routes) {
            const key = toActivityTileKey(
                route?.metadata?.activityId || route?.id || '',
            )
            if (!key) {
                continue
            }
            const ids = tilesPayload[key]
            if (!Array.isArray(ids)) {
                continue
            }
            for (const id of ids) {
                const tileId = Number(id)
                if (Number.isFinite(tileId)) {
                    visited.add(tileId)
                }
            }
        }
        return [...visited]
    }

    function readVisibilityFlags(settings, isOsm) {
        const showRoutes = settings[STORAGE_KEYS.showRoutes] !== false
        const showTiles = !isOsm && settings[STORAGE_KEYS.showTiles] !== false
        return { showRoutes, showTiles }
    }

    function sendBridgeCommand(payload) {
        return new Promise((resolve) => {
            const requestId = `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
            let done = false

            const onResponse = (event) => {
                const detail = event.detail || {}
                if (detail.requestId !== requestId || done) {
                    return
                }
                done = true
                clearTimeout(timer)
                window.removeEventListener(BRIDGE_EVENT_RESPONSE, onResponse)
                resolve(detail)
            }

            const timer = window.setTimeout(() => {
                if (done) {
                    return
                }
                done = true
                window.removeEventListener(BRIDGE_EVENT_RESPONSE, onResponse)
                resolve({
                    ok: false,
                    error: 'Map bridge timed out waiting for page response.',
                })
            }, getBridgeTimeoutMs())

            window.addEventListener(BRIDGE_EVENT_RESPONSE, onResponse)
            window.dispatchEvent(
                new CustomEvent(BRIDGE_EVENT_REQUEST, {
                    detail: { ...payload, requestId },
                }),
            )
        })
    }

    function fetchJsonMessage(type, endpoint, forceRefresh = false) {
        return new Promise((resolve, reject) => {
            chrome.runtime.sendMessage(
                { type, endpoint, forceRefresh },
                (response) => {
                    if (chrome.runtime.lastError) {
                        reject(new Error(chrome.runtime.lastError.message))
                        return
                    }
                    if (!response || !response.ok) {
                        reject(
                            new Error(
                                response?.error || `Failed to fetch (${type}).`,
                            ),
                        )
                        return
                    }
                    resolve(response.data)
                },
            )
        })
    }

    async function fetchRoutes(endpoint, forceRefresh = false) {
        return fetchJsonMessage('FETCH_ROUTES_JSON', endpoint, forceRefresh)
    }

    async function fetchTiles(endpoint, forceRefresh = false) {
        return fetchJsonMessage('FETCH_TILES_JSON', endpoint, forceRefresh)
    }

    async function getSettings() {
        return new Promise((resolve) => {
            chrome.storage.sync.get(DEFAULT_SETTINGS, resolve)
        })
    }

    function rememberAppliedState({
        endpoint,
        sportTypes,
        style,
        routeCount,
        tileCount,
        showRoutes,
        showTiles,
        routesLoaded,
        tilesLoaded,
        tilesWarning,
    }) {
        OVERLAY_STATE.active = true
        OVERLAY_STATE.routeCount = routeCount
        OVERLAY_STATE.tileCount = tileCount
        OVERLAY_STATE.endpoint = endpoint
        OVERLAY_STATE.sportTypesKey = sportTypesKey(sportTypes)
        OVERLAY_STATE.style = style
        OVERLAY_STATE.showRoutes = showRoutes
        OVERLAY_STATE.showTiles = showTiles
        OVERLAY_STATE.routesLoaded = Boolean(routesLoaded)
        OVERLAY_STATE.tilesLoaded = Boolean(tilesLoaded)
        OVERLAY_STATE.tilesWarning = tilesWarning || ''
    }

    function clearAppliedState() {
        OVERLAY_STATE.active = false
        OVERLAY_STATE.routeCount = 0
        OVERLAY_STATE.tileCount = 0
        OVERLAY_STATE.endpoint = ''
        OVERLAY_STATE.sportTypesKey = ''
        OVERLAY_STATE.style = null
        OVERLAY_STATE.showRoutes = true
        OVERLAY_STATE.showTiles = true
        OVERLAY_STATE.routesLoaded = false
        OVERLAY_STATE.tilesLoaded = false
        OVERLAY_STATE.tilesWarning = ''
    }

    function currentOverlayCounts() {
        return {
            ok: true,
            enabled: true,
            routeCount: OVERLAY_STATE.routeCount,
            tileCount: OVERLAY_STATE.tileCount,
            tilesWarning: OVERLAY_STATE.tilesWarning,
        }
    }

    async function applyOverlay(
        { endpoint, enabled, forceRefresh },
        ensureCurrent,
    ) {
        injectBridgeScript()

        async function sendCurrentCommand(payload) {
            ensureCurrent()
            pendingBridgeMutations += 1
            try {
                const result = await sendBridgeCommand(payload)
                ensureCurrent()
                return result
            } finally {
                pendingBridgeMutations -= 1
            }
        }

        if (enabled) {
            const settingsForSite = await getSettings()
            ensureCurrent()
            if (!isCurrentSiteEnabled(settingsForSite)) {
                throw new Error(
                    'Extension is disabled on this site. Enable it in the popup.',
                )
            }
        }

        if (!enabled) {
            const disableResult = await sendCurrentCommand({
                action: 'disable',
            })
            if (!disableResult.ok) {
                throw new Error(
                    disableResult.error || 'Failed to disable overlay.',
                )
            }
            clearAppliedState()
            return { ok: true, enabled: false, routeCount: 0, tileCount: 0 }
        }

        if (!endpoint) {
            throw new Error(
                'Set a routes endpoint in the extension popup first.',
            )
        }

        const settings = await getSettings()
        ensureCurrent()
        const isOsm = isOsmIdEditorPage()
        const { showRoutes, showTiles } = readVisibilityFlags(settings, isOsm)
        const style = normalizeStyle({
            lineColor: settings[STORAGE_KEYS.lineColor],
            lineOpacity: settings[STORAGE_KEYS.lineOpacity],
            lineWidth: settings[STORAGE_KEYS.lineWidth],
        })
        const nextSportKey = sportTypesKey(settings[STORAGE_KEYS.sportTypes])

        if (!showRoutes && !showTiles) {
            const disableResult = await sendCurrentCommand({
                action: 'disable',
            })
            if (!disableResult.ok) {
                throw new Error(
                    disableResult.error || 'Failed to clear overlay.',
                )
            }
            rememberAppliedState({
                endpoint,
                sportTypes: settings[STORAGE_KEYS.sportTypes],
                style,
                routeCount: 0,
                tileCount: 0,
                showRoutes,
                showTiles,
                routesLoaded: false,
                tilesLoaded: false,
                tilesWarning: '',
            })
            return {
                ok: true,
                enabled: true,
                routeCount: 0,
                tileCount: 0,
                tilesWarning: '',
            }
        }

        const geometryUnchanged =
            OVERLAY_STATE.active &&
            OVERLAY_STATE.endpoint === endpoint &&
            OVERLAY_STATE.sportTypesKey === nextSportKey
        const needsRoutesLoad = showRoutes && !OVERLAY_STATE.routesLoaded
        const needsTilesLoad = showTiles && !OVERLAY_STATE.tilesLoaded
        const visibilityChanged =
            OVERLAY_STATE.showRoutes !== showRoutes ||
            OVERLAY_STATE.showTiles !== showTiles
        const styleChanged = !stylesEqual(style, OVERLAY_STATE.style)

        if (
            geometryUnchanged &&
            !forceRefresh &&
            !needsRoutesLoad &&
            !needsTilesLoad
        ) {
            if (!visibilityChanged && !styleChanged) {
                return currentOverlayCounts()
            }

            let styleOk = !styleChanged
            if (styleChanged) {
                const styleResult = await sendCurrentCommand({
                    action: 'updateStyle',
                    style,
                })
                if (styleResult.ok) {
                    OVERLAY_STATE.style = style
                    styleOk = true
                }
            }

            if (styleOk && !visibilityChanged) {
                return currentOverlayCounts()
            }

            if (styleOk && visibilityChanged) {
                const visibilityResult = await sendCurrentCommand({
                    action: 'updateVisibility',
                    showRoutes,
                    showTiles,
                })
                if (visibilityResult.ok) {
                    OVERLAY_STATE.showRoutes = showRoutes
                    OVERLAY_STATE.showTiles = showTiles
                    return currentOverlayCounts()
                }
            }
            // Fall through to full apply if a bridge fast path is unavailable.
        }

        const payload = await fetchRoutes(endpoint, forceRefresh)
        ensureCurrent()
        const routes = await normalizeRoutes(payload, {
            sportTypes: settings[STORAGE_KEYS.sportTypes],
            endpoint,
        })

        ensureCurrent()

        let tileIds = []
        let tilesWarning = ''
        if (showTiles) {
            const tilesEndpoint = deriveTilesEndpoint(endpoint)
            if (!tilesEndpoint) {
                tilesWarning = `Could not derive tiles URL (expected ${CURRENT_ROUTES_PATH}).`
            } else {
                try {
                    const tilesPayload = await fetchTiles(
                        tilesEndpoint,
                        forceRefresh,
                    )
                    tileIds = collectTileIdsForRoutes(tilesPayload, routes)
                } catch (error) {
                    tilesWarning =
                        error instanceof Error
                            ? `${error.message} Explorer tiles require Dreeve v5.6.0+ (${CURRENT_TILES_PATH}).`
                            : `Explorer tiles require Dreeve v5.6.0+ (${CURRENT_TILES_PATH}).`
                }
            }
        }

        ensureCurrent()

        const routesToDraw = showRoutes ? routes : []
        if (
            showRoutes &&
            !routesToDraw.length &&
            !(showTiles && tileIds.length)
        ) {
            throw new Error('No valid routes found in endpoint response.')
        }
        if (
            !routesToDraw.length &&
            showTiles &&
            !tileIds.length &&
            !tilesWarning
        ) {
            throw new Error(
                'No explorer tiles found for the selected activities.',
            )
        }
        if (
            !routesToDraw.length &&
            showTiles &&
            !tileIds.length &&
            tilesWarning
        ) {
            throw new Error(tilesWarning)
        }

        // OSM iD: routes only; ignore tiles payload.
        const applyResult = await sendCurrentCommand({
            action: 'apply',
            routes: routesToDraw,
            tileIds: isOsm ? [] : tileIds,
            showRoutes,
            showTiles: isOsm ? false : showTiles,
            style,
        })
        if (!applyResult.ok) {
            throw new Error(applyResult.error || 'Could not apply overlay.')
        }

        rememberAppliedState({
            endpoint,
            sportTypes: settings[STORAGE_KEYS.sportTypes],
            style,
            routeCount: routesToDraw.length,
            tileCount: tileIds.length,
            showRoutes,
            showTiles,
            routesLoaded: showRoutes,
            tilesLoaded: showTiles && !tilesWarning,
            tilesWarning,
        })
        return {
            ok: true,
            enabled: true,
            routeCount: routesToDraw.length,
            tileCount: tileIds.length,
            tilesWarning,
        }
    }

    async function handleApplyRequested(
        endpoint,
        enabled,
        forceRefresh = false,
    ) {
        const request = ++latestOverlayRequest
        if (pendingBridgeMutations > 0) {
            // A previous command may already have changed the map. The next
            // apply must rebuild instead of trusting the previous snapshot.
            OVERLAY_STATE.active = false
        }
        const ensureCurrent = () => {
            if (request !== latestOverlayRequest) {
                throw SUPERSEDED_OVERLAY_REQUEST
            }
        }
        try {
            const result = await applyOverlay(
                { endpoint, enabled, forceRefresh },
                ensureCurrent,
            )
            ensureCurrent()
            OVERLAY_STATE.lastError = ''
            return result
        } catch (error) {
            if (
                error === SUPERSEDED_OVERLAY_REQUEST ||
                request !== latestOverlayRequest
            ) {
                return { ok: false, error: 'Overlay request was superseded.' }
            }
            OVERLAY_STATE.lastError =
                error instanceof Error ? error.message : 'Overlay failed.'
            clearAppliedState()
            return { ok: false, error: OVERLAY_STATE.lastError }
        }
    }

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || message.type !== 'APPLY_OVERLAY') {
            return undefined
        }

        handleApplyRequested(
            message.endpoint ? message.endpoint : '',
            Boolean(message.enabled),
            Boolean(message.forceRefresh),
        ).then((result) => sendResponse(result))
        return true
    })

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || message.type !== 'GET_OVERLAY_STATUS') {
            return undefined
        }

        sendResponse({
            ok: true,
            active: OVERLAY_STATE.active,
            routeCount: OVERLAY_STATE.routeCount,
            tileCount: OVERLAY_STATE.tileCount,
            tilesWarning: OVERLAY_STATE.tilesWarning,
            error: OVERLAY_STATE.lastError,
        })
        return false
    })

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || message.type !== 'PROBE_MAP') {
            return undefined
        }

        injectBridgeScript()
        sendBridgeCommand({ action: 'status' }).then((detail) => {
            sendResponse({
                ok: Boolean(detail?.ok),
                ready: Boolean(detail?.ready),
                error: detail?.error || '',
            })
        })
        return true
    })
    chrome.storage.onChanged.addListener((changes, areaName) => {
        const siteChange = changes[STORAGE_KEYS.siteEnabledByOrigin]
        if (areaName !== 'sync' || !siteChange) {
            return
        }
        const origin = currentPageOrigin()
        if (
            isSiteEnabledForOrigin(origin, siteChange.oldValue) &&
            !isSiteEnabledForOrigin(origin, siteChange.newValue)
        ) {
            void handleApplyRequested('', false)
        }
    })
    ;(async () => {
        // Inject immediately: OSM must restore #id-container before iD boots;
        // MapLibre/Mapbox sites need early constructor hooks.
        injectBridgeScript()

        const settings = await getSettings()
        if (!isCurrentSiteEnabled(settings)) {
            return
        }
        const endpoint = String(settings[STORAGE_KEYS.endpoint] || '').trim()
        const enabled = Boolean(settings[STORAGE_KEYS.enabled])
        if (enabled && latestOverlayRequest === 0) {
            await handleApplyRequested(endpoint, true, false)
        }
    })()
})()
