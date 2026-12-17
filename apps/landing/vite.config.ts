import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import fs from 'node:fs'
import path from 'node:path'
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib'
import { defineConfig, loadEnv, type Plugin } from 'vite'

// The edge serves dist as it is (@fastify/static, preCompressed): text files get .br and .gz siblings here, once, at
// the best levels, instead of being compressed per request. The HTML pages are served from memory and compressed there.
function precompress(): Plugin {
  let outDir = ''
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))
  return {
    name: 'eko-precompress',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      for (const file of walk(outDir)) {
        if (!/\.(?:js|css|svg|json|txt)$/.test(file)) continue
        const data = fs.readFileSync(file)
        if (data.length < 1024) continue
        fs.writeFileSync(`${file}.br`, brotliCompressSync(data, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: data.length } }))
        fs.writeFileSync(`${file}.gz`, gzipSync(data, { level: 9 }))
      }
    },
  }
}

// One landing build per chain: VITE_EKO_CHAIN (Dockerfile.edge passes EKO_CHAIN) picks the copy in src/chain.ts.
// index.html is the Elysium page as it has always been and an Elysium build leaves it untouched; a Robinhood build
// swaps its description meta for the Robinhood one (the non-affiliation line the earlier Robinhood landing used).
const ROBINHOOD_DESCRIPTION = 'Source-available trench terminal, deterministic on-chain risk scanner (github.com/eko-labs/eko-terminal), guarded Uniswap v4 quotes, and stateless MCP preflight server (/mcp) built on Robinhood Chain. Not affiliated with, endorsed by, or officially connected with Robinhood Markets, Inc.'

const OG_IMAGE = 'https://ekoterminal.com/icons/eko-og.png'

function shareMeta(url: string, title: string, description: string): string {
  return [
    '<meta property="og:type" content="website" />',
    '<meta property="og:site_name" content="EKO" />',
    `<meta property="og:url" content="${url}" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:image" content="${OG_IMAGE}" />`,
    '<meta property="og:image:width" content="1200" />',
    '<meta property="og:image:height" content="630" />',
    '<meta name="twitter:card" content="summary_large_image" />',
    '<meta name="twitter:site" content="@EkoTerminal" />',
    `<meta name="twitter:title" content="${title}" />`,
    `<meta name="twitter:description" content="${description}" />`,
    `<meta name="twitter:image" content="${OG_IMAGE}" />`,
  ].join('\n    ')
}

function chainHtml(chain: string | undefined): Plugin {
  return {
    name: 'eko-chain-html',
    transformIndexHtml(html, ctx) {
      if (chain !== 'robinhood') return html
      if (/(^|\/)index\.html$/.test(ctx.filename)) {
        const next = html.replace(/(<meta name="description" content=")[^"]*(")/, `$1${ROBINHOOD_DESCRIPTION}$2`)
        if (next === html) throw new Error('index.html has no description meta for the Robinhood build to replace')
        return next.replace(/(<meta name="description"[^>]*>)/, `$1\n    ${shareMeta('https://ekoterminal.com/', 'EKO — Every move has a cause.', ROBINHOOD_DESCRIPTION)}`)
      }
      if (/(^|\/)docs\.html$/.test(ctx.filename)) {
        return html.replace(/(<meta name="description"[^>]*>)/, `$1\n    ${shareMeta('https://ekoterminal.com/docs', 'EKO Docs — Pre-trade checks & terminal guide', 'Use the EKO terminal to find tracked coins, read deterministic checks, connect agents via MCP, and trade from your own wallet.')}`)
      }
      if (/(^|\/)whitepaper\.html$/.test(ctx.filename)) {
        return html.replace(/(<meta name="description"[^>]*>)/, `$1\n    ${shareMeta('https://ekoterminal.com/whitepaper', 'EKO Whitepaper', 'How EKO tracks new coins, evaluates buyer risk, and prepares wallet-signed trades on Robinhood Chain.')}`)
      }
      return html
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  base: '/site/',
  plugins: [react(), tailwindcss(), chainHtml(loadEnv(mode, process.cwd(), 'VITE_').VITE_EKO_CHAIN), precompress()],
  build: { rolldownOptions: { input: { main: 'index.html', docs: 'docs.html', whitepaper: 'whitepaper.html' } } },
}))
