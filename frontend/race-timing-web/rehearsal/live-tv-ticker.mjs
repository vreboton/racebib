// Run from frontend/race-timing-web with the same Playwright installation as live-tv.mjs.
// No server, real accounts or DB required. All routes are fulfilled in memory.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'vite'

const { chromium } = createRequire(resolve('../../race-day-pwa/package.json'))('playwright')
const output = process.env.REHEARSAL_ARTIFACTS
if (output) await mkdir(output, { recursive: true })
const entry = resolve('src/main.ts').replaceAll('\\', '/')
const bundle = await build({
  logLevel: 'error',
  plugins: [{
    name: 'ticker-fixture', enforce: 'pre',
    load(id) {
      if (id !== entry) return
      return `
        import { createApp, h } from 'vue'
        import { createVuetify } from 'vuetify'
        import { VApp, VDialog } from 'vuetify/components'
        import 'vuetify/styles'
        import './styles/main.scss'
        import Screen from './components/events/LiveTvScreen.vue'
        const preview = location.search === '?preview'
        const display = () => h(Screen, { eventId: 'test', publicView: !preview, preview })
        createApp(() => h(VApp, null, () => preview
          ? h(VDialog, { modelValue: true, fullscreen: true }, display) : display()))
          .use(createVuetify()).mount('#app')
      `
    },
  }],
  build: { write: false, rollupOptions: { input: entry } },
})
const script = bundle.output.find(file => file.isEntry).code
const css = bundle.output.filter(file => file.fileName.endsWith('.css')).map(file => file.source).join('\n')
const modes = ['finishers', 'overview', 'leaderboard', 'checkpoints', 'announcements']
const normal = { id: 'n', revision: 1, priority: 'Normal', raceId: null, title: 'Finish village',
  message: 'Collect your finisher shirt at the pavilion.', expiresUtc: null }
const scoped = { ...normal, id: 's', raceId: 'a', title: 'Cutoff extended', message: 'Finish cutoff extended by 30 minutes.' }
const emergency = { ...scoped, id: 'e', raceId: 'b', priority: 'Emergency', title: 'Lightning warning',
  message: 'Stop and take shelter at the next staffed checkpoint.' }
const latest = Array.from({ length: 6 }, (_, i) => ({
  key: String(i), bib: String(2001 + i), name: ['Amara Villanueva', 'Miguel Santos', 'Sofia Mercado',
    'Rafael Garcia', 'Elena Cruz', 'Marco Santiago'][i], category: 'Open', division: 'Overall',
  finish: new Date(Date.now() - i * 60000).toISOString(), elapsed: 13200000000 + i * 60000000, official: i % 2 === 0,
}))
const race = { id: 'a', name: '60KM', latest, starts: [], basis: 'Gun', cutoffBasis: 'Gun',
  registered: 60, checkedIn: 60, started: 60, onCourse: 54, finished: 6, official: 3, dns: 0, dnf: 0, dq: 0,
  boards: [{ division: 'Overall', rows: latest }], checkpoints: [{ sequence: 1, name: 'Ridge',
    passed: 6, arrivals: [{ name: 'Amara', bib: '2001', at: latest[0].finish }] }] }

async function verify(browser, height, preview) {
  const page = await browser.newPage({ viewport: { width: height * 16 / 9, height } })
  page.setDefaultTimeout(5000)
  await page.clock.install()
  await page.addInitScript(() => { Math.random = () => 0 })
  let messages = [normal]
  let denied = false
  let requests = 0
  await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<meta charset="utf-8"><link rel="stylesheet" href="/style.css"><div id="app"></div><script type="module" src="/app.js"></script>' })
    if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body: css })
    if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script })
    if (!path.startsWith('/api/')) return route.abort()
    requests++
    if (denied) return route.fulfill({ status: 404, json: {} })
    const now = new Date().toISOString()
    return route.fulfill({ json: {
      name: 'Ilaya Trail Run — Mountain Challenge Championships and Endurance Festival',
      organizer: 'Highland Trail Series', zone: 'Asia/Manila', generated: now, serverUtc: now, messages,
      races: [race, { ...race, id: 'b', name: '30KM', latest: [], boards: [], checkpoints: [] }],
      settings: { enabled: modes, order: modes, rotationSeconds: 20, refreshSeconds: 15,
        theme: 'dark', automatic: true, branding: true, priority: true, highlights: true, races: [] },
    } })
  })
  const strip = page.locator('.ticker-track')
  const settle = () => page.waitForFunction(() =>
    !document.querySelector('.fade-enter-active,.fade-leave-active,.v-dialog-transition-enter-active') &&
    !document.getAnimations().some(a => a.playState === 'running' && a.effect.getTiming().iterations === 1))
  const shot = async name => {
    await settle()
    if (output) await page.screenshot({ path: resolve(output, name + '-' + (preview ? 'preview' : 'display') + '-' + height + '.png') })
  }
  async function refresh(next) {
    messages = next
    const response = page.waitForResponse(r => r.url().includes('/api/'))
    await page.clock.fastForward(15100)
    await response
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
  }
  async function visible(expected) {
    await page.waitForFunction(text => {
      const item = Array.from(document.querySelectorAll('.ticker .item')).find(node => node.textContent.includes(text))
      if (!item?.textContent.includes(text)) return false
      const range = document.createRange()
      range.selectNodeContents(item)
      const box = document.querySelector('.viewport').getBoundingClientRect()
      const rect = range.getBoundingClientRect()
      const body = item.lastChild
      range.setStart(body, 0)
      range.setEnd(body, Math.min(10, body.length))
      const start = range.getBoundingClientRect()
      return rect.left >= box.left && rect.top >= box.top && rect.bottom <= box.bottom &&
        start.left >= box.left && start.right <= box.right
    }, expected)
  }
  async function layout(controls) {
    const problems = await page.locator('.canvas').evaluate(root => {
      const box = root.getBoundingClientRect()
      const ticker = root.querySelector('.ticker').getBoundingClientRect()
      const nav = root.querySelector('nav')?.getBoundingClientRect()
      const issues = []
      if (Math.abs(ticker.width - box.width) > 1 || Math.abs(ticker.bottom - box.bottom) > 1) issues.push('ticker bounds')
      if (nav && (nav.bottom > ticker.top || nav.top < root.querySelector('header').getBoundingClientRect().bottom)) issues.push('control row')
      const status = root.querySelector('.status').getBoundingClientRect()
      const updated = root.querySelector('.connection time').getBoundingClientRect()
      if (updated.top < status.bottom || Math.abs(updated.right - status.right) > 1) issues.push('status alignment')
      for (const el of root.querySelectorAll('h1,header small,.connection,.clock,.heading,.hero,.competitor,.point,.stats,.arrivals,.race-strip')) {
        const rect = el.getBoundingClientRect()
        if (rect.bottom > ticker.top + 1 || (nav && rect.top < nav.bottom && rect.bottom > nav.top)) issues.push(el.className || el.tagName)
        if (el.matches('h1,header small,.connection') && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)) issues.push([el.className, el.scrollWidth, el.clientWidth, el.scrollHeight, el.clientHeight])
      }
      return { controls: !!nav, issues }
    })
    assert.deepEqual(problems, { controls, issues: [] })
  }
  await page.goto('http://localhost/' + (preview ? '?preview' : ''))
  await strip.waitFor()
  await settle()
  await strip.evaluate(el => { window.motion = el.getAnimations()[0]; window.motion.currentTime = 10000 })
  await visible('Finish village')
  await shot('normal')
  for (const [i, mode] of modes.entries()) {
    await page.locator('.screen').dispatchEvent('pointermove')
    await page.locator('nav select').selectOption(mode)
    await page.locator('nav select').evaluate(el => el.blur())
    await page.locator(['.finishers', '.overview', '.results:not(.finishers)', '.point', '.hero'][i]).first().waitFor()
    await settle()
    await layout(true)
    if (!i) await shot('long-name')
    await page.clock.fastForward(4000)
    await layout(false)
    assert(await strip.evaluate(el => el.getAnimations()[0] === window.motion))
  }
  await page.locator('.screen').dispatchEvent('pointermove')
  await page.locator('nav select').selectOption('finishers')
  await page.locator('nav select').evaluate(el => el.blur())
  await page.locator('.finishers').waitFor()
  await refresh([scoped, normal])
  await strip.evaluate(el => { el.getAnimations()[0].currentTime = 10000 })
  await visible('[60KM] Cutoff extended')
  await shot('race')
  await page.locator('.ticker button').focus()
  await page.keyboard.press('Space')
  await strip.evaluate(el => { window.motion = el.getAnimations()[0] })
  await refresh([scoped, normal])
  assert(await strip.evaluate(el => el.getAnimations()[0] === window.motion && window.motion.playState === 'paused'))
  const changed = { ...scoped, title: 'Course update', message: 'Additional water at the ridge. Keep the access lane clear for incoming runners.' }
  await refresh([changed, normal])
  await visible('[60KM] Course update')
  await shot('paused')
  await page.locator('.viewport').focus()
  await page.keyboard.press('ArrowRight')
  await page.waitForFunction(() => document.querySelector('.viewport').scrollLeft > 0)
  const scrolled = await page.locator('.viewport').evaluate(el => el.scrollLeft)
  await refresh([changed, normal])
  assert(await page.locator('.viewport').evaluate(el => el.scrollLeft > 0))
  assert(scrolled > 0)
  await refresh([changed, { ...normal, title: 'Water available' }])
  await visible('Water available')
  await refresh([emergency, normal])
  await visible('[30KM] Lightning warning')
  await page.locator('.hero.emergency').waitFor()
  await settle()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.hero.emergency')).opacity === '1')
  await page.locator('.screen').dispatchEvent('pointermove')
  await layout(true)
  await shot('emergency')
  await page.clock.fastForward(4000)
  await layout(false)
  await refresh([{ ...scoped, raceId: 'missing' }])
  await visible('[Race unavailable] Cutoff extended')
  await refresh([normal])
  await visible('Finish village')
  await page.locator('.ticker button').focus()
  await page.keyboard.press('Enter')
  await visible('Finish village')
  assert(await strip.evaluate(el => el.getAnimations()[0]?.playState === 'running'))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  // Wait for the media-query change event and Vue's subsequent render.
  await page.locator('.viewport.reading[tabindex="0"]').waitFor()
  await visible('Finish village')
  assert(await strip.evaluate(el => !el.getAnimations().length))
  denied = true
  await refresh([])
  await page.locator('.ticker').waitFor({ state: 'detached' })
  const count = requests
  await page.clock.fastForward(60000)
  assert.equal(requests, count)
  console.log(height, preview ? 'preview' : 'display', 'passed')
  await page.close()
}
const browser = await chromium.launch({ executablePath: process.env.REHEARSAL_BROWSER })
try {
  for (const height of [720, 1080, 2160]) for (const preview of [false, true]) await verify(browser, height, preview)
} finally { await browser.close() }
