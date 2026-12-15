import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Locally bundled, licensed fonts (swap loading via @fontsource defaults).
import '@fontsource-variable/fraunces/opsz.css'
import '@fontsource-variable/source-sans-3/index.css'
import '@fontsource/ibm-plex-mono/600.css'
import 'material-symbols/rounded.css'
// The ChronoWeave M3 Expressive contract (imported once), then feature styles.
import './styles/m3-expressive.css'
import './styles/app.css'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { boot } from './lib/store'

document.body.classList.add('cw-app')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary variant="app">
      <App />
    </ErrorBoundary>
  </StrictMode>,
)

void boot()
