<template>
  <aside v-if="messages.length" class="ticker" :class="{ urgent }" aria-label="Announcements" @click.stop>
    <button type="button" :aria-label="paused ? 'Resume ticker' : 'Pause ticker'"
      :title="paused ? 'Resume ticker' : 'Pause ticker'" @click="togglePlayback">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path :d="paused ? 'M4 2 14 8 4 14Z' : 'M3 2H7V14H3ZM10 2H14V14H10Z'" />
      </svg>
    </button>
    <div :key="content" class="viewport">
      <!-- Reserve the tallest emergency across rotations without adding accessible duplicates. -->
      <template v-if="urgent && messages.length > 1">
        <span v-for="(message, i) in messages" :key="'size-' + i" class="measure" aria-hidden="true">
          <strong><template v-if="message.raceName">[{{ message.raceName }}] </template>{{ message.title }}</strong> — {{ message.message }}
        </span>
      </template>
      <Transition name="notice" :css="!reduced">
        <span v-if="item" :key="index" class="item">
          <strong><template v-if="item.raceName">[{{ item.raceName }}] </template>{{ item.title }}</strong> — {{ item.message }}
        </span>
      </Transition>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Message } from '../../services/liveTv'

const props = defineProps<{ messages: (Message & { raceName: string | null })[] }>()
const urgent = computed(() => props.messages[0]?.priority === 'Emergency')
// A snapshot refresh or a schedule-only edit must not reset the rotation.
const lines = computed(() => props.messages.map(m =>
  JSON.stringify([m.raceId, m.raceName, m.title, m.message, m.priority])))
const content = computed(() => JSON.stringify(lines.value))
const paused = ref(false)
const index = ref(0)
const item = computed(() => props.messages[index.value])
const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)')
const reduced = ref(preference?.matches ?? false)
// Replace changed content immediately, even while paused or mid-fade.
watch(lines, (next, prior) => {
  if (next.length === prior.length && next.every((line, i) => line === prior[i])) return
  index.value = paused.value ? Math.max(0, next.findIndex(line => !prior.includes(line))) : 0
})
watch([content, paused], (_, __, cleanup) => {
  if (paused.value || props.messages.length < 2) return
  const timer = window.setInterval(() => {
    index.value = (index.value + 1) % props.messages.length
  }, 20_000)
  cleanup(() => window.clearInterval(timer))
}, { immediate: true })

function togglePlayback() { paused.value = !paused.value }
function motionChanged() { reduced.value = preference?.matches ?? false }
watch(() => props.messages.length > 0, (visible, _, cleanup) => {
  if (!visible || !preference) return
  motionChanged()
  preference.addEventListener('change', motionChanged)
  cleanup(() => preference.removeEventListener('change', motionChanged))
}, { immediate: true })

</script>

<style scoped>
.ticker {
  grid-row:-2;
  display:flex;
  align-items:center;
  min-width:0;
  min-height:0;
  align-self:stretch;
  /* Extend through the canvas's 3.4% gutters. */
  margin-inline:calc(-100% * 3.4 / 93.2);
  background:#06121d;
  color:white;
  border-top:1px solid #405264;
  font-size:1.9cqw;
}
.urgent { background:#8f1228 }
button { flex:none; margin-inline:.8cqw; display:grid; place-items:center; width:2.5cqw; height:2.5cqw; border-radius:50%; color:inherit; background:#ffffff24 }
button:focus-visible { outline:.2cqw solid white; outline-offset:-.2cqw }
svg { width:1.15cqw; fill:currentColor }
.viewport { display:grid; flex:1; min-width:0; padding-right:1cqw; align-items:center }
.item,
.measure {
  grid-area:1 / 1;
  min-width:0;
  line-height:1.25;
  overflow-wrap:anywhere;
}
.ticker:not(.urgent) .item {
  display:-webkit-box;
  -webkit-box-orient:vertical;
  -webkit-line-clamp:2;
  overflow:hidden;
}
.urgent { padding-block:.55cqw; font-size:1.6cqw }
.measure { visibility:hidden; pointer-events:none }
.notice-enter-active,.notice-leave-active { transition:opacity 500ms linear }
.notice-enter-from,.notice-leave-to { opacity:0 }
@media (prefers-reduced-motion: reduce) {
  .notice-enter-active,.notice-leave-active { transition:none }
}
</style>
