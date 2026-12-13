import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const tailnetName = process.env.SENTINEL_TAILNET_NAME?.trim()

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5198,
    strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:5199' },
    allowedHosts: tailnetName ? [tailnetName] : [],
  },
})
