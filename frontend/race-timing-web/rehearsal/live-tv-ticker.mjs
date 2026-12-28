// Run from frontend/race-timing-web with the same Playwright installation as live-tv.mjs.
// No server, real accounts or DB required. All routes are fulfilled in memory.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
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

async function verify(browser, height, preview, timing = false) {
  const page = await browser.newPage({ viewport: { width: height * 16 / 9, height } })
  page.setDefaultTimeout(5000)
  const start = Date.now()
  await page.clock.install({ time: start })
  if (timing) await page.clock.pauseAt(start + 10000)
  await page.addInitScript(() => { Math.random = () => 0 })
  const third = { ...normal, id: 'third', title: 'Water station' }
  const sequence = [normal, scoped, third]
  let messages = timing ? sequence : [normal]
  let denied = false
  let requests = 0
  let serverOffset
  let scheduledGun = start - 25 * 3600000
  await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<meta charset="utf-8"><link rel="stylesheet" href="/style.css"><div id="app"></div><script type="module" src="/app.js"></script>' })
    if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body: css })
    if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script })
    if (!path.startsWith('/api/')) return route.abort()
    requests++
    if (denied) return route.fulfill({ status: 404, json: {} })
    const now = serverOffset == null ? new Date().toISOString()
      : new Date(await page.evaluate(() => Date.now()) + serverOffset).toISOString()
    return route.fulfill({ json: {
      name: 'Ilaya Trail Run — Mountain Challenge Championships and Endurance Festival',
      organizer: 'Highland Trail Series', zone: 'Asia/Manila', generated: now, serverUtc: now, messages,
      races: [
        { ...race, distanceKm: 60, scheduledGunUtc: new Date(scheduledGun).toISOString() },
        { ...race, id: 'b', distanceKm: 30, name: '30KM', latest: [], boards: [], checkpoints: [] },
      ],
      settings: { enabled: modes, order: modes, rotationSeconds: 20, refreshSeconds: 15,
        theme: 'dark', automatic: true, branding: true, priority: true, highlights: true, races: [] },
    } })
  })
  const strip = page.getByRole('complementary', { name: 'Announcements' })
  const items = strip.locator('.item')
  async function current(title) {
    assert.deepEqual(await items.locator('strong').allTextContents(), [title])
    return items.evaluate(el => {
      const style = getComputedStyle(el)
      if (style.opacity !== '1' || style.transform !== 'none' || el.getAnimations().length)
        throw Error('Expected stationary, opaque announcement')
      return el.getBoundingClientRect().toJSON()
    })
  }
  async function motion(reducedMotion) {
    await page.evaluate(() => {
      const media = matchMedia('(prefers-reduced-motion: reduce)')
      window.preferenceChanged = new Promise(resolve => media.addEventListener('change', () => resolve(), { once: true }))
    })
    await page.emulateMedia({ reducedMotion })
    await page.evaluate(() => window.preferenceChanged)
  }
  async function rotation() {
    const titles = [normal.title, '[60KM] Cutoff extended', third.title]
    let elapsed = 0
    async function until(ms) {
      await page.clock.runFor(ms - elapsed)
      elapsed = ms
    }
    for (let i = 1; i <= 5; i++) {
      const deadline = i * 20000
      const from = titles[(i - 1) % 3], to = titles[i % 3]
      await until(deadline - 1)
      await current(from)
      assert(requests > 1)
      await until(deadline)
      if (i === 3 || i === 4) {
        await current(to)
        if (i === 4) {
          await until(deadline + 9000)
          await motion('no-preference')
          await current(to)
        }
        continue
      }
      assert.deepEqual(await items.locator('strong').allTextContents(), [from, to])
      const positions = () => items.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()))
      const before = await positions()
      await until(deadline + 48) // Vue applies transition classes across two animation frames.
      const transitions = await items.evaluateAll(nodes => nodes.map(el => {
        const animations = el.getAnimations()
        if (animations.length !== 1) throw Error('Expected one transition per item')
        const [a] = animations
        a.pause()
        a.currentTime = 250
        return [a.transitionProperty, a.effect.getTiming().duration, Number(getComputedStyle(el).opacity)]
      }))
      assert.deepEqual(transitions, [['opacity', 500, 0.5], ['opacity', 500, 0.5]])
      assert.deepEqual(await positions(), before)
      if (i === 2) {
        await motion('reduce')
        assert.deepEqual(await items.evaluateAll(nodes => nodes.filter(n => Number(getComputedStyle(n).opacity) > 0)
          .map(n => n.querySelector('strong').textContent)), [to])
      } else {
        await items.evaluateAll(nodes => Promise.all(nodes.flatMap(n => n.getAnimations()).map(a => {
          a.play()
          return a.finished
        })))
      }
      await until(deadline + 550)
      assert.deepEqual(await current(to), before[1])
    }
    await page.close()
    console.log('Three-message motion and polling sequence passed')
  }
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
    await current(expected)
    assert.doesNotMatch(await strip.innerText(), /\bannouncements\b/i)
    assert(await items.evaluate(el => {
      const box = el.closest('aside').getBoundingClientRect()
      const rect = el.getBoundingClientRect()
      return rect.left >= box.left && rect.right <= box.right && rect.top >= box.top &&
        rect.bottom <= box.bottom && el.scrollWidth <= el.clientWidth + 1
    }))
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
  // scheduleStart queues the first poll with setTimeout(0) under deterministic jitter.
  // Let it run before waiting for the snapshot-backed region on the paused clock.
  if (timing) await page.clock.runFor(1)
  await strip.waitFor()
  if (timing) return rotation()
  await settle()
  const initial = await current(normal.title)
  const single = await items.elementHandle()
  await visible('Finish village')
  await shot('normal')
  for (const [i, mode] of modes.entries()) {
    await page.locator('.screen').dispatchEvent('pointermove')
    await page.locator('nav select').selectOption(mode)
    await page.locator('nav select').evaluate(el => el.blur())
    await page.locator(['.finishers', '.overview', '.results:not(.finishers)', '.point', '.hero'][i]).first().waitFor()
    await settle()
    await layout(true)
    assert.match(await page.locator('header .clock').innerText(), /^25:[0-5]\d:[0-5]\d$/)
    assert.equal(await page.locator('header .status').textContent(), 'Connected')
    assert.match(await page.locator('header .connection time').innerText(), /updated/i)
    if (!i) await shot('long-name')
    await page.clock.fastForward(4000)
    await layout(false)
    assert.deepEqual(await current(normal.title), initial)
    assert(await single.evaluate(el => el.isConnected))
  }
  await page.locator('.screen').dispatchEvent('pointermove')
  await page.locator('nav select').selectOption('finishers')
  await page.locator('nav select').evaluate(el => el.blur())
  await page.locator('.finishers').waitFor()
  await refresh([scoped, normal])
  await visible('[60KM] Cutoff extended')
  await shot('race')
  await page.locator('.ticker button').focus()
  await page.keyboard.press('Space')
  await refresh([scoped, normal])
  await refresh([scoped, normal])
  await visible('[60KM] Cutoff extended')
  const changed = { ...scoped, title: 'Course update', message: 'Additional water at the ridge. Keep the access lane clear for incoming runners.' }
  await refresh([changed, normal])
  await visible('[60KM] Course update')
  await shot('paused')
  await refresh([changed, normal])
  await visible('[60KM] Course update')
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
  await motion('reduce')
  await refresh([emergency, normal])
  await visible('[30KM] Lightning warning')
  await refresh(sequence)
  await visible(normal.title)
  await refresh(sequence)
  await page.clock.fastForward(5000)
  await visible('[60KM] Cutoff extended')
  const long = { ...emergency, message: 'Stop at the next checkpoint. ' + 'Stay with your group. '.repeat(12) +
    'Do not cross the bridge. Wait for the all-clear.' }
  const medium = { ...emergency, message: 'Leave exposed ridges and seek shelter at the nearest staffed checkpoint. Stay with your group. Do not cross the bridge.' }
  const maximum = { ...emergency, title: 'Emergency weather advisory '.repeat(4).slice(0, 90),
    message: 'Stay at the checkpoint.\n'.repeat(14).padEnd(360, 'X') }
  const unbroken = { ...emergency, title: 'W'.repeat(90), message: 'W'.repeat(360) }
  async function readable(size, notice) {
    const problems = await items.evaluate((item, notice) => {
      const errors = []
      const ticker = item.closest('aside')
      const hero = document.querySelector('.hero.emergency')
      const box = el => el.getBoundingClientRect()
      const normalize = text => text.replace(/\s+/g, ' ').trim()
      if (normalize(item.textContent) !== normalize('[30KM] ' + notice.title + ' — ' + notice.message))
        errors.push('incomplete announcement')
      if (box(hero).bottom > box(ticker).top + 1 ||
        box(hero).top < box(document.querySelector('.heading')).bottom - 1 ||
        box(ticker.querySelector('button')).right > box(item).left + 1) errors.push('adjacent overlap')
      // A font's range can exceed its line box without any pixels being clipped.
      // Compare fractional range edges against the panel and actual clipping axes.
      function clipped(el, panel) {
        const range = document.createRange()
        range.selectNodeContents(el)
        const rects = [...range.getClientRects()].filter(r => r.width > 0)
        if (!rects.length || getComputedStyle(el).webkitLineClamp !== 'none') return true
        let left = 0, top = 0, right = innerWidth, bottom = innerHeight
        for (let parent = el; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent)
          const rect = box(parent)
          if (parent === panel || style.overflowX !== 'visible') {
            left = Math.max(left, rect.left + parseFloat(style.borderLeftWidth))
            right = Math.min(right, rect.right - parseFloat(style.borderRightWidth))
          }
          if (parent === panel || style.overflowY !== 'visible') {
            top = Math.max(top, rect.top + parseFloat(style.borderTopWidth))
            bottom = Math.min(bottom, rect.bottom - parseFloat(style.borderBottomWidth))
          }
        }
        return rects.some(r => r.left < left || r.right > right || r.top < top || r.bottom > bottom)
      }
      if (clipped(item, ticker)) errors.push('ticker text clipped')
      for (const el of hero.querySelectorAll('h3,p')) {
        if (clipped(el, hero)) errors.push(el.tagName + ' clipped')
      }

      // Same text and font, fractional origin, then cut the first line in half.
      const fixture = document.createElement('div')
      fixture.style.cssText = 'position:fixed;left:0;top:10.25px;width:100%;padding:10px;overflow:hidden'
      const copy = item.cloneNode(true)
      copy.style.display = 'block'
      fixture.append(copy)
      ticker.append(fixture)
      try {
        if (Number.isInteger(box(copy).top) || clipped(copy, ticker.closest('.canvas'))) errors.push('visible control rejected')
        fixture.style.height = 10 + parseFloat(getComputedStyle(copy).lineHeight) / 2 + 'px'
        if (!clipped(copy, ticker.closest('.canvas'))) errors.push('clipped control accepted')
      } finally {
        fixture.remove()
      }

      return errors
    }, notice)
    assert.deepEqual(problems, [], size + ' emergency: ' + problems.join(', '))
  }
  for (const [size, notice] of Object.entries({ short: emergency, medium, long, maximum, unbroken })) {
    await refresh([notice, normal])
    await visible('[30KM] ' + notice.title)
    await page.locator('.hero.emergency').waitFor()
    await settle()
    await shot(size + '-emergency')
    await layout(false)
    await readable(size, notice)
    console.log(height, preview ? 'preview' : 'display', size, 'readability and controls passed')
  }

  // HIGH-03: exercise each side of both compact thresholds, including 42/140 wide glyphs.
  const patterns = {
    words: ['Emergency shelter at the ridge checkpoint', 'Wait at the aid station until the race director gives clearance. '],
    wide: ['W', 'W'],
    breaks: ['Bridge closed\nUse the marked detour', 'Stop at the checkpoint.\nWait for the marshal.\n'],
  }
  const fit = (text, length) => text.repeat(Math.ceil(length / text.length)).slice(0, length).trimEnd().padEnd(length, '!')
  const boundaries = []
  for (const [pattern, [title, message]] of Object.entries(patterns)) {
    for (const t of [41, 42, 43]) for (const m of [139, 140, 141]) {
      const notice = { ...emergency, title: fit(title, t), message: fit(message, m) }
      const key = 'boundary-' + pattern + '-' + t + '-' + m
      await refresh([notice, normal])
      await page.locator('.hero.emergency').waitFor()
      await settle()
      const panel = page.locator('.hero.emergency')
      const metrics = await panel.evaluate(el => {
        const box = node => node.getBoundingClientRect().toJSON()
        const style = getComputedStyle(el)
        const inner = box(el).height - ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
          .reduce((sum, prop) => sum + parseFloat(style[prop]), 0)
        const layer = selector => {
          const node = el.querySelector(selector)
          const range = document.createRange()
          range.selectNodeContents(node)
          const css = getComputedStyle(node)
          return { box: box(node), text: range.getBoundingClientRect().toJSON(), font: parseFloat(css.fontSize),
            line: parseFloat(css.lineHeight), compact: node.classList.contains('compact') }
        }
        const width = box(el).width - ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']
          .reduce((sum, prop) => sum + parseFloat(style[prop]), 0)
        return { main: box(el), inner, width, container: style.containerName, label: layer('small'),
          title: layer('h3'), message: layer('p'), ticker: box(document.querySelector('.ticker')) }
      })
      boundaries.push({ key, ...metrics })
      const compact = t > 42 || m > 140
      const constrained = !compact && metrics.width / metrics.inner >= 14 / 5
      assert.equal(metrics.title.compact, t > 42, key)
      assert.equal(metrics.message.compact, m > 140, key)
      assert.equal(metrics.container, compact ? 'none' : 'emergency-panel', key)
      const unit = (constrained ? metrics.inner : metrics.main.width) / 100
      const scale = compact ? [1.9, 1.55] : constrained ? [11, 8] : [4.3, 3]
      assert.deepEqual([metrics.title.font, metrics.message.font].map(Math.round),
        scale.map(n => Math.round(n * unit)), key)
      assert(metrics.label.box.height >= Math.floor(metrics.label.line), key + ' collapsed label')
      assert(metrics.label.box.top >= metrics.main.top && metrics.label.box.bottom <= metrics.title.box.top &&
        metrics.title.box.bottom <= metrics.message.box.top && metrics.message.box.bottom <= metrics.main.bottom, key)
      assert.equal(await panel.locator('h3').textContent(), notice.title)
      assert.equal(await panel.locator('p').textContent(), notice.message)
      await visible('[30KM] ' + notice.title)
      await layout(false)
      await readable(key, notice)
      if (t === 42 && m === 140) await shot(key)
      await refresh([notice, normal])
      assert.deepEqual(await strip.evaluate(el => el.getBoundingClientRect().toJSON()), metrics.ticker, key)
      await visible('[30KM] ' + notice.title)
      await refresh([normal])
      await panel.waitFor({ state: 'detached' })
      await visible(normal.title)
      assert.equal(await items.evaluate(el => getComputedStyle(el).webkitLineClamp), '2')
    }
  }
  assert.equal(boundaries.length, 27)
  if (output) await writeFile(resolve(output, 'boundaries-' + (preview ? 'preview' : 'display') + '-' + height + '.json'),
    JSON.stringify(boundaries, null, 2))
  console.log(height, preview ? 'preview' : 'display', boundaries.length, 'typography boundaries passed')

  const warning = { ...medium, id: 'f', title: 'Bridge closed' }
  const shelter = { ...long, id: 'g', title: 'Shelter in place' }
  const mixed = [emergency, warning, shelter]
  async function geometry(name, queue) {
    await settle()
    const data = await strip.evaluate(root => {
      const box = el => el.getBoundingClientRect().toJSON()
      const viewport = root.querySelector('.viewport')
      const hero = document.querySelector('.hero.emergency')
      const ticker = box(root)
      const main = box(hero)
      const style = getComputedStyle(root)
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      const borders = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
      function layer(el) {
        const css = getComputedStyle(el)
        return { ...box(el), title: el.querySelector('strong').textContent, area: css.gridArea,
          font: [css.fontFamily, css.fontSize, css.lineHeight, css.fontWeight], wrap: css.overflowWrap, hidden: el.getAttribute('aria-hidden'),
          visibility: css.visibility, pointer: css.pointerEvents }
      }
      const visible = layer(viewport.querySelector('.item'))
      const measures = [...viewport.querySelectorAll('.measure')].map(layer)
      const tallest = Math.max(visible.height, ...measures.map(m => m.height))
      const expected = Math.max(box(root.closest('.canvas')).height / 10, tallest + padding + borders)
      const ranges = [...hero.querySelectorAll('h3,p'), viewport.querySelector('.item')].flatMap(el => {
        const range = document.createRange()
        range.selectNodeContents(el)
        return [...range.getClientRects()].filter(r => r.width).map(r => ({ r, panel: hero.contains(el) ? main : ticker }))
      })
      return { rows: getComputedStyle(viewport).gridTemplateRows, visible, measures, ticker, main,
        padding, borders, tallest, expected, overlap: Math.max(0, main.bottom - ticker.top),
        clipped: Math.max(0, ...ranges.map(({ r, panel }) =>
          Math.max(panel.top - r.top, r.bottom - panel.bottom, panel.left - r.left, r.right - panel.right))) }
    })
    if (output) {
      const file = name + '-' + (preview ? 'preview' : 'display') + '-' + height
      await writeFile(resolve(output, file + '.json'), JSON.stringify({ eligible: queue.length, ...data }, null, 2))
      await shot(name)
    }
    assert.equal(data.rows.split(' ').length, 1, name + ': extra grid rows ' + data.rows)
    const active = data.measures.find(m => m.title === data.visible.title)
    assert.equal(active?.height, data.visible.height)
    assert.deepEqual(data.measures.map(m => m.title), queue.map(n => '[30KM] ' + n.title))
    for (const m of data.measures) {
      assert.equal(m.area, data.visible.area)
      assert.equal(m.width, data.visible.width)
      assert.deepEqual(m.font, data.visible.font)
      assert.equal(m.wrap, 'anywhere')
      assert.deepEqual([m.hidden, m.visibility, m.pointer], ['true', 'hidden', 'none'])
    }
    // Blink quantizes each padding edge to a 1/64 CSS pixel layout unit.
    assert(Math.abs(data.ticker.height - data.expected) <= 2 / 64, JSON.stringify(data))
    assert.equal(data.clipped, 0)
    assert.equal(data.overlap, 0)
    return data.ticker.height
  }
  const pair = [emergency, warning]
  const maximums = [maximum, { ...maximum, id: 'h', title: 'A'.repeat(90), message: 'Stay inside. '.repeat(27).padEnd(360, 'Z') }]
  const strings = [unbroken, { ...unbroken, id: 'i', title: 'M'.repeat(90), message: 'M'.repeat(360) }]

  async function checkQueue(name, queue, index) {
    const notice = queue[index]
    await page.locator('.hero.emergency').waitFor()
    await settle()
    await visible('[30KM] ' + notice.title)
    await layout(false)
    await readable(name, notice)
    return geometry(name, queue)
  }

  async function rotateQueue(name, queue) {
    await refresh([...queue, normal])
    const reserved = await checkQueue(name, queue, 0)
    for (let i = 1; i < queue.length; i++) {
      await page.clock.fastForward(20000)
      assert.equal(await checkQueue(name + '-' + i, queue, i), reserved)
    }
    return reserved
  }

  // Reduced motion: every eligible notice must replace the previous one in place.
  await rotateQueue('two', pair)
  await rotateQueue('maximums', maximums)
  await rotateQueue('strings', strings)
  await motion('no-preference')
  await refresh([...mixed, normal])
  const reserved = await checkQueue('mixed', mixed, 0)
  const first = await items.elementHandle()
  await refresh([...mixed, normal])
  assert(await first.evaluate(el => el.isConnected))
  assert.equal(await checkQueue('poll', mixed, 0), reserved)

  // The unchanged refresh consumed 15.1s of the first 20s interval.
  for (const [index, advance] of [[1, 5000], [2, 20000]]) {
    await page.clock.fastForward(advance)
    await page.waitForFunction(() => {
      const layers = document.querySelectorAll('.ticker .item')
      return layers.length === 2 && [...layers].every(el => {
        const opacity = Number(getComputedStyle(el).opacity)
        const animations = el.getAnimations()
        return opacity > 0 && opacity < 1 && animations.length === 1 &&
          animations[0].transitionProperty === 'opacity' && animations[0].effect.getTiming().duration === 500
      })
    })
    assert.equal(await strip.evaluate(el => el.getBoundingClientRect().height), reserved)
    await items.nth(1).waitFor({ state: 'detached' })
    assert.equal(await checkQueue('rotation-' + index, mixed, index), reserved)
  }

  await refresh([...pair, normal])
  assert(await checkQueue('removed', pair, 0) < reserved)
  await refresh(sequence)
  await visible(normal.title)
  assert.equal(await strip.locator('.measure').count(), 0)
  assert.equal(await items.evaluate(el => getComputedStyle(el).webkitLineClamp), '2')
  await shot('cleared')
  await page.clock.fastForward(20000)
  await page.waitForFunction(title => {
    const layers = document.querySelectorAll('.ticker .item')
    return layers.length === 1 && layers[0].querySelector('strong').textContent === title &&
      !layers[0].getAnimations().length
  }, '[60KM] Cutoff extended')
  await visible('[60KM] Cutoff extended')
  console.log(height, preview ? 'preview' : 'display', 'two, mixed, maximums, strings, rotation, poll, removal, clearance passed')

  // The panel follows absolute server slots. The ticker starts a new interval
  // when its queue changes. Two alerts repeat together after LCM(30s, 40s).
  const bridge = { ...emergency, id: 'edge', title: 'EMERGENCY WARNING: BRIDGE CROSSING CLOSED',
    message: 'DO NOT CROSS THE BRIDGE. MOVE TO THE NEAREST STAFFED CHECKPOINT NOW. WAIT FOR THE RACE DIRECTOR TO ISSUE THE ALL CLEAR BEFORE CONTINUING.' }
  const queue = [bridge, unbroken]
  await motion('reduce')
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000)
  const origin = await page.evaluate(() => Date.now()) + 15100
  const epoch = Date.UTC(2026, 0, 1, 0, 0, 2)
  serverOffset = epoch - origin
  scheduledGun = epoch - 25 * 3600000
  const clock = ms => new Date(ms + 8 * 3600000).toISOString().slice(11, 19) // Asia/Manila
  const timeline = []
  let mixedHeight
  messages = [...queue, normal]
  // The panel changes at +13s, +28s, ...; polls at +15s and ticker changes at +20s.
  const checkpoints = new Set([0])
  for (let t = 15; t <= 120; t += 15) checkpoints.add(t - 2).add(t)
  for (let t = 20; t <= 120; t += 20) checkpoints.add(t)
  for (const seconds of [...checkpoints].sort((a, b) => a - b)) {
    const target = origin + seconds * 1000
    const delta = target - await page.evaluate(() => Date.now())
    await page.clock.fastForward(delta)
    const server = target + serverOffset
    if (seconds % 15 === 0) {
      await page.getByText('Updated ' + clock(server), { exact: true }).waitFor()
    }
    // Flush Vue's out-in frame callbacks under the paused, reduced-motion clock.
    await page.clock.runFor(128)
    const mainIndex = Math.floor(server / 15000) % queue.length
    const tickerIndex = Math.floor((target - origin) / 20000) % queue.length
    const panel = page.locator('.hero.emergency')
    const duration = '25:' + new Date(seconds * 1000).toISOString().slice(14, 19)
    assert.equal(await page.locator('.clock').innerText(), duration)
    assert.equal(await panel.locator('h3').textContent(), queue[mainIndex].title)
    assert.equal(await panel.locator('p').textContent(), queue[mainIndex].message)
    assert.equal(await panel.locator('.compact').count(), mainIndex === 0 ? 0 : 2)
    await current('[30KM] ' + queue[tickerIndex].title)
    const state = await panel.evaluate(el => ({
      main: el.getBoundingClientRect().toJSON(),
      ticker: document.querySelector('.ticker').getBoundingClientRect().toJSON(),
      browser: Date.now(), animations: el.getAnimations({ subtree: true }).map(a => a.playState),
    }))
    assert.deepEqual(state.animations, [])
    timeline.push({ seconds, server, mainIndex, tickerIndex, requests, ...state })
    const key = 'cycle-' + seconds
    if (seconds === 0 || mainIndex !== timeline.at(-2).mainIndex || tickerIndex !== timeline.at(-2).tickerIndex) {
      const reserved = await checkQueue(key, queue, tickerIndex)
      mixedHeight ??= reserved
    }
    assert.equal(state.ticker.height, mixedHeight)
    assert.deepEqual(state.main, timeline[0].main)
  }
  assert.equal(timeline.at(-1).requests - timeline[0].requests, 8)
  if (output) await writeFile(resolve(output, 'cycle-' + (preview ? 'preview' : 'display') + '-' + height + '.json'),
    JSON.stringify({ origin, epoch, queue, timeline }, null, 2))
  await page.clock.resume()
  await refresh(sequence)
  await visible(normal.title)
  assert.equal(await strip.locator('.measure').count(), 0)
  await refresh(sequence)
  await page.clock.fastForward(5000)
  await visible('[60KM] Cutoff extended')
  console.log(height, preview ? 'preview' : 'display', 'mixed 120s cycle and clearance passed')

  await refresh([])
  await strip.waitFor({ state: 'detached' })
  await refresh([normal])
  await visible(normal.title)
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
  await verify(browser, 1080, false, true)
  for (const height of [720, 1080, 2160]) for (const preview of [false, true]) await verify(browser, height, preview)
} finally { await browser.close() }
