<template>
  <aside v-if="messages.length" class="ticker" :class="{ urgent }" aria-label="Announcements" @click.stop>
    <div class="label">
      <button type="button" :aria-label="paused ? 'Resume ticker' : 'Pause ticker'"
        :title="paused ? 'Resume ticker' : 'Pause ticker'" @click="togglePlayback">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path :d="paused ? 'M4 2 14 8 4 14Z' : 'M3 2H7V14H3ZM10 2H14V14H10Z'" />
        </svg>
      </button>
      ANNOUNCEMENTS
    </div>
    <div ref="viewport" class="viewport" role="region" aria-label="Announcement text"
      :class="{ reading }" :tabindex="reading ? 0 : -1" @keydown.left.stop @keydown.right.stop>
      <div :key="content" ref="track" class="ticker-track" :class="{ paused }">
        <span v-for="item in messages" :key="item.id" class="item">
          <strong><template v-if="item.raceName">[{{ item.raceName }}] </template>{{ item.title }}</strong> — {{ item.message }}
        </span>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref, watch, watchPostEffect } from 'vue'
import type { Message } from '../../services/liveTv'

const props = defineProps<{ messages: (Message & { raceName: string | null })[] }>()
const urgent = computed(() => props.messages[0]?.priority === 'Emergency')
// A snapshot refresh or a schedule-only edit must not restart the animation.
const lines = computed(() => props.messages.map(m =>
  JSON.stringify([m.raceId, m.raceName, m.title, m.message, m.priority])))
const content = computed(() => JSON.stringify(lines.value))
const paused = ref(false)
const viewport = ref<HTMLElement>()
const track = ref<HTMLElement>()
const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)')
const reduced = ref(preference?.matches ?? false)
// Freeze the existing animation on pause. A replacement track would freeze offscreen,
// so display its text statically until the operator resumes.
const changedWhilePaused = ref(false)
const reading = computed(() => reduced.value || changedWhilePaused.value)
let changedIndex = 0
watch(lines, (next, previous) => {
  if (next.length === previous.length && next.every((line, i) => line === previous[i])) return
  changedIndex = Math.max(0, next.findIndex(line => !previous.includes(line)))
  changedWhilePaused.value = paused.value
})
function togglePlayback() {
  paused.value = !paused.value
  if (!paused.value) changedWhilePaused.value = false
}
function motionChanged() { reduced.value = preference?.matches ?? false }
watch(() => props.messages.length > 0, (visible, _, cleanup) => {
  if (!visible || !preference) return
  motionChanged()
  preference.addEventListener('change', motionChanged)
  cleanup(() => preference.removeEventListener('change', motionChanged))
}, { immediate: true })

watchPostEffect(cleanup => {
  const strip = track.value
  const frame = viewport.value
  if (!strip || !frame) return
  const offset = frame.scrollLeft
  frame.scrollLeft = 0
  if (reading.value) {
    // Bring the first changed notice into view even if earlier items fill the strip.
    const item = strip.children[changedIndex]
    if (item && changedIndex > 0) {
      frame.scrollLeft = item.getBoundingClientRect().left - strip.getBoundingClientRect().left
    }
    strip.dataset.static = 'true'
    return
  }
  // One traversal covers the viewport (leading padding) plus the actual text.
  // Four em per second keeps reading speed proportional to the display size.
  const measure = () => {
    const speed = 4 * parseFloat(getComputedStyle(strip).fontSize)
    if (strip.offsetWidth && speed) strip.style.animationDuration = strip.offsetWidth / speed + 's'
  }
  measure()
  // Resume from the visible part of the static strip rather than a blank leading gap.
  if (strip.dataset.static) {
    const em = parseFloat(getComputedStyle(strip).fontSize)
    if (em) strip.style.animationDelay = -(frame.clientWidth - em + offset) / (4 * em) + 's'
    delete strip.dataset.static
  }
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(measure)
  observer.observe(strip)
  observer.observe(frame)
  cleanup(() => observer.disconnect())
})
</script>

<style scoped>
.ticker {
  grid-row:-2;
  display:flex;
  align-self:stretch;
  /* Extend through the canvas's 3.4% gutters. */
  margin-inline:calc(-100% * 3.4 / 93.2);
  background:#06121d;
  color:white;
  border-top:1px solid #405264;
  font-size:1.9cqw;
}
.label {
  display:flex;
  flex:none;
  align-items:center;
  gap:.65cqw;
  padding:0 1.65cqw 0 2.65cqw;
  font-size:1.13cqw;
  font-weight:750;
  letter-spacing:.09em;
  background:#143846;
  border-right:.25cqw solid #6ff0be;
}
.urgent { background:#8f1228 }
.urgent .label { background:#b51c34; border-color:white }
button { display:grid; place-items:center; width:2.5cqw; height:2.5cqw; border-radius:50%; color:inherit; background:#ffffff24 }
button:focus-visible,.viewport:focus-visible { outline:.2cqw solid white; outline-offset:-.2cqw }
svg { width:1.15cqw; fill:currentColor }
.viewport { flex:1; min-width:0; display:flex; align-items:center; overflow:hidden }
.ticker-track {
  flex:none;
  box-sizing:content-box;
  width:max-content;
  padding-left:100%;
  white-space:nowrap;
  animation:scroll-left linear infinite;
}
.item + .item::before { content:"◆"; margin-inline:1.8em; font-size:.65em; vertical-align:middle; color:#6ff0be }
.urgent .item + .item::before { color:white }
.paused { animation-play-state:paused }
@keyframes scroll-left { to { transform:translate3d(-100%,0,0) } }
@media (prefers-reduced-motion: reduce) {
  button { display:none }
}
.reading { overflow-x:auto; scroll-behavior:auto }
.reading .ticker-track { animation:none; padding-inline:1em }
</style>
