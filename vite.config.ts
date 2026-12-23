/// <reference lib="dom" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

const appVersion = process.env.npm_package_version ?? '0.0.0'
const buildTime = new Date().toISOString()
const buildId = process.env.VITE_BUILD_ID?.trim() || buildTime
/** Bumped when Mapbox became the sole map provider — invalidates stale Leaflet SW caches. */
const cacheVersion = `pack-${appVersion}-mapbox-v3`

export default defineConfig({
  assetsInclude: ['**/*.wasm'],
  build: {
    rolldownOptions: {
      output: {
        // Kept apart from app code so a new release does not make everyone download them again.
        codeSplitting: {
          groups: [
            { name: 'mapbox', test: /node_modules[\\/]mapbox-gl/, priority: 2 },
            {
              name: 'vendor',
              test: /node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler|@supabase|framer-motion|motion-dom|motion-utils)[\\/]/,
              priority: 1,
            },
          ],
        },
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __BUILD_TIME__: JSON.stringify(buildTime),
    __BUILD_ID__: JSON.stringify(buildId),
    __CACHE_VERSION__: JSON.stringify(cacheVersion),
  },
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['favicon.png', 'apple-touch-icon.png', 'pack-icon.png'],
      manifest: {
        name: 'Pack',
        short_name: 'Pack',
        description: 'Personal relationship memory tool',
        theme_color: '#0A0A0A',
        background_color: '#0A0A0A',
        display: 'standalone',
        orientation: 'portrait',
        scope: '/',
        start_url: '/',
        icons: [
          {
            src: 'pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: false,
        // Pages come from the network first (below). These two lines stop Workbox from
        // answering them straight from the saved copy, which would hide new releases.
        navigateFallback: null,
        directoryIndex: null,
        globPatterns: ['**/*.{html,js,css,ico,png,svg,woff2,wasm,webmanifest}'],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.hostname.endsWith('supabase.co'),
            handler: 'NetworkOnly',
            options: {
              cacheName: `${cacheVersion}-supabase-network-only`,
            },
          },
          {
            urlPattern: ({ request }) => request.mode === 'navigate',
            handler: 'NetworkFirst',
            options: {
              cacheName: `${cacheVersion}-html`,
              networkTimeoutSeconds: 4,
              plugins: [
                {
                  // Offline or on a slow connection, always open the page saved with the
                  // current scripts. An older copy could ask for scripts that are gone.
                  cacheWillUpdate: async () => null,
                  cachedResponseWillBeUsed: async () =>
                    caches.match('/index.html', { ignoreSearch: true }),
                },
              ],
            },
          },
          {
            urlPattern: ({ request, url }) =>
              request.destination !== 'document' && url.pathname.startsWith('/assets/'),
            handler: 'CacheFirst',
            options: {
              cacheName: `${cacheVersion}-static-assets`,
              expiration: { maxEntries: 80, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: `${cacheVersion}-google-fonts`,
              expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
        ],
      },
    }),
  ],
})
