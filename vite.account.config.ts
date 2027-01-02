// The account.beebeeb.io build: a second entry (account.html -> src/account/) next to Drive's.
// It shares Drive's plugins and tokens but none of Drive's pages or providers, and writes to
// dist-account/ so Drive's own build (vite.config.ts -> dist/) is untouched.
import { copyFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import wasm from 'vite-plugin-wasm'
import pkg from './package.json' with { type: 'json' }
import { devCspPlugin, preloadFontsPlugin, preloadWasmPlugin } from './vite.config'

const PORT = 5176
const OUT_DIR = 'dist-account'
/**
 * Of Drive's public/ folder only the icons and the list of our Android apps: no service worker,
 * offline page or office files.
 */
const PUBLIC_FILES = ['favicon.svg', 'favicon-16.png', 'favicon-32.png', 'apple-touch-icon.png', '.well-known/assetlinks.json']

/**
 * The account app is a single-page app whose page is account.html. In the build it is
 * written as index.html, so a plain static server (nginx try_files ... /index.html) serves
 * it for every route (accountOutputPlugin). In dev every page route is answered with account.html.
 */
function accountHtmlPlugin(): Plugin {
  return {
    name: 'beebeeb-account-html',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? '/'
        const path = url.split('?')[0]
        const isPage =
          req.method === 'GET' &&
          (req.headers.accept ?? '').includes('text/html') &&
          !path.startsWith('/@') &&
          !path.startsWith('/src/') &&
          !path.startsWith('/node_modules/') &&
          !/\.[a-z0-9]+$/i.test(path)
        if (isPage) req.url = '/account.html' + url.slice(path.length)
        next()
      })
    },
  }
}

/** Build only: account.html becomes index.html, and the public files are copied next to it. */
function accountOutputPlugin(): Plugin {
  return {
    name: 'beebeeb-account-output',
    apply: 'build',
    closeBundle() {
      renameSync(join(OUT_DIR, 'account.html'), join(OUT_DIR, 'index.html'))
      for (const f of PUBLIC_FILES) {
        mkdirSync(dirname(join(OUT_DIR, f)), { recursive: true })
        copyFileSync(join('public', f), join(OUT_DIR, f))
      }
    },
  }
}

/** Dev only: let the Vite client's websocket on this port through the meta CSP. */
function accountDevSocketPlugin(): Plugin {
  return {
    name: 'beebeeb-account-dev-socket',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(/(connect-src [^;]*?)(;)/, `$1 ws://localhost:${PORT}$2`)
    },
  }
}

const PROD_API = 'https://api.beebeeb.io'

/**
 * Build only: the meta CSP's connect-src names the API the bundle talks to. account.html says
 * https://api.beebeeb.io; a build with another VITE_API_URL (a local preview against a dev API)
 * gets that origin instead, so production still comes out as 'self' https://api.beebeeb.io.
 */
function accountBuildCspPlugin(apiUrl: string): Plugin {
  return {
    name: 'beebeeb-account-build-csp',
    apply: 'build',
    transformIndexHtml(html) {
      if (apiUrl === PROD_API) return html
      return html.replace(/(connect-src [^;]*?)https:\/\/api\.beebeeb\.io/, `$1${new URL(apiUrl).origin}`)
    },
  }
}

export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const apiUrl = env.VITE_API_URL || 'http://localhost:3001'
  // The bundle falls back to the production API when VITE_API_URL is unset (src/account/api.ts).
  const buildApiUrl = env.VITE_API_URL || PROD_API
  return {
    plugins: [
      react(),
      tailwindcss(),
      wasm(),
      preloadWasmPlugin(),
      preloadFontsPlugin(),
      devCspPlugin(apiUrl),
      accountBuildCspPlugin(buildApiUrl),
      accountDevSocketPlugin(),
      accountHtmlPlugin(),
      accountOutputPlugin(),
    ],
    worker: {
      format: 'es',
      plugins: () => [wasm()],
    },
    publicDir: command === 'serve' ? 'public' : false,
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
    },
    build: {
      target: 'esnext',
      outDir: OUT_DIR,
      emptyOutDir: true,
      rollupOptions: {
        input: 'account.html',
      },
    },
    server: {
      port: PORT,
      strictPort: true,
      fs: { allow: ['.', '/wasm-pkg', '../core'] },
    },
  }
})
