// Shared by extension modules and the classic content script.
;(() => {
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

    const SPORT_TYPE_OPTIONS = [
        { value: 'Ride', label: 'Ride' },
        { value: 'Walk', label: 'Walk' },
        { value: 'Water', label: 'Water' },
        { value: 'Winter', label: 'Winter' },
    ]

    function isValidEndpoint(value) {
        try {
            const url = new URL(value)
            return url.protocol === 'http:' || url.protocol === 'https:'
        } catch {
            return false
        }
    }

    function normalizeSportTypes(rawValue) {
        const allowed = new Set(
            SPORT_TYPE_OPTIONS.map((option) => option.value),
        )
        if (!Array.isArray(rawValue)) {
            return []
        }

        const normalized = new Set()
        for (const value of rawValue) {
            const item = String(value).trim()
            if (!item) {
                continue
            }
            if (allowed.has(item)) {
                normalized.add(item)
            }
        }

        return [...normalized]
    }

    function validateRouteStyle({ lineColor, lineOpacity, lineWidth }) {
        if (!/^#[0-9a-fA-F]{6}$/.test(lineColor)) {
            throw new Error('Route color must be a valid hex color.')
        }
        if (
            !Number.isFinite(lineOpacity) ||
            lineOpacity < 0.05 ||
            lineOpacity > 1
        ) {
            throw new Error('Opacity must be between 0.05 and 1.')
        }
        if (!Number.isFinite(lineWidth) || lineWidth < 1 || lineWidth > 12) {
            throw new Error('Width must be between 1 and 12.')
        }
    }

    globalThis.DreeveSettings = {
        STORAGE_KEYS,
        DEFAULT_SETTINGS,
        SPORT_TYPE_OPTIONS,
        isValidEndpoint,
        normalizeSportTypes,
        validateRouteStyle,
    }
})()
