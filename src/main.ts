import './assets/main.css'

import { createApp } from 'vue'
import { createPinia } from 'pinia'

import App from './App.vue'
import router from './router'
import { rehydrateStores } from './stores/rehydrate'

const app = createApp(App)

app.use(createPinia())
app.use(router)

// Restore persisted state BEFORE mounting (issue #44). The stores each write to
// localStorage on every change but nothing ever read it back, so a refresh
// silently dropped the hider's hand and the round's phase. Must run after
// `app.use(createPinia())` — the stores need an active Pinia — and before
// mount, so the first render already has the restored state.
rehydrateStores()

app.mount('#app')
