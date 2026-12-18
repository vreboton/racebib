<template>
  <div class="tv-panel">
    <div class="d-flex align-center flex-wrap ga-3">
      <div class="flex-grow-1"><h2>Live TV</h2><p>Venue screens · {{ zone }}</p></div>
      <v-chip :color="published ? 'success' : 'default'">{{ published ? 'Public display enabled' : 'Organizer access only' }}</v-chip>
      <v-btn variant="outlined" :disabled="busy" @click="load">Reload</v-btn>
    </div>
    <v-alert v-if="error || success" :type="error ? 'error' : 'success'" variant="tonal" role="status">{{ error || success }}</v-alert>
    <template v-if="config && settings">
      <v-card variant="outlined" class="pa-5">
        <h3>Display configuration</h3>
        <div class="columns mt-4">
          <div>
            <p class="text-overline">Rotation · {{ modes(settings).length * settings.rotationSeconds }} seconds</p>
            <div v-for="(mode, i) in settings.order" :key="mode" class="mode">
              <v-checkbox v-model="settings.enabled" :value="mode" :label="labels[mode]" hide-details density="compact" />
              <v-btn icon="mdi-arrow-up" :aria-label="'Move ' + labels[mode] + ' up'" variant="text" :disabled="!i" @click="move(i, -1)" />
              <v-btn icon="mdi-arrow-down" :aria-label="'Move ' + labels[mode] + ' down'" variant="text" :disabled="i === settings.order.length - 1" @click="move(i, 1)" />
            </div>
            <p v-if="!settings.enabled.length" class="text-error">Enable at least one display mode.</p>
            <v-select v-model="settings.races" label="Races" placeholder="All races" persistent-placeholder multiple chips clearable
              :items="config.races" item-title="name" item-value="id" hint="Leave empty to include all active races." persistent-hint class="mt-5" />
          </div>
          <div>
            <div class="pair">
              <v-text-field v-model.number="settings.rotationSeconds" label="Rotate (sec)" type="number" min="5" max="300" hint="5–300" persistent-hint />
              <v-text-field v-model.number="settings.refreshSeconds" label="Refresh (sec)" type="number" min="15" max="300" hint="15–300" persistent-hint />
            </div>
            <v-select v-model="settings.theme" :items="['dark','light']" label="Theme" density="compact" class="mt-3" hide-details />
            <v-switch v-for="option in switches" :key="option.key" v-model="settings[option.key]" :label="option.label" hide-details density="compact" color="primary" />
            <p class="text-caption">Emergency notices always take precedence. Public screens show display names, bibs, divisions and published notices. Review names and messages for private participant information before enabling public access.</p>
            <v-switch v-model="config.publicEnabled" label="Enable public display" hide-details color="warning" />
          </div>
        </div>
        <div class="actions mt-4">
          <v-btn color="primary" :loading="busy" :disabled="!valid" @click="save">Save configuration</v-btn>
          <v-btn variant="text" :disabled="busy" @click="restore">Restore defaults</v-btn>
          <v-btn variant="outlined" @click="preview = true">Preview saved rotation</v-btn>
        </div>
      </v-card>
      <v-card variant="outlined" class="pa-5">
        <div class="actions"><h3 class="flex-grow-1">Announcements</h3><v-btn variant="outlined" @click="edit()">New announcement</v-btn></div>
        <p v-if="!config.messages.length" class="mt-3">No announcements yet.</p>
        <article v-for="m in config.messages" :key="m.id" class="notice">
          <strong>{{ m.title }}</strong> · {{ m.priority }} · {{ state(m) }} · {{ raceName(m.raceId) }}
          <p>{{ m.message }}</p>
          <small>{{ date(m.startsUtc) || 'Immediate' }} – {{ date(m.expiresUtc) || 'No expiry' }} · {{ zone }}</small>
          <details><summary>Audit details</summary>Created {{ date(m.createdUtc) }} by {{ m.createdBy }} · Updated {{ date(m.modifiedUtc) }} by {{ m.modifiedBy }}</details>
          <div class="actions mt-2">
            <v-btn size="small" @click="edit(m)">Edit</v-btn>
            <v-btn size="small" :disabled="busy" @click="submit({ ...m, active: !m.active })">{{ m.active ? 'Unpublish' : 'Publish' }}</v-btn>
            <v-btn size="small" color="error" variant="text" :disabled="busy" @click="retire(m)">Retire</v-btn>
          </div>
        </article>
      </v-card>
      <v-card variant="outlined" class="pa-5">
        <h3>Launch display</h3>
        <p class="my-2">Open the organizer display for 12 hours of read-only access. Copied organizer links require sign-in. Use F for fullscreen, arrow keys to switch screens and Space to pause or resume.</p>
        <div v-for="url in urls" :key="url.href" class="actions mt-3">
          <v-btn color="primary" @click="launch(url.href)">Open {{ url.name }} display</v-btn>
          <v-btn variant="outlined" @click="copy(url.href)">Copy {{ url.name }} URL</v-btn>
          <small>{{ url.href }}</small>
        </div>
      </v-card>
    </template>
    <v-dialog v-model="preview" fullscreen>
      <LiveTvScreen v-if="preview" :event-id="eventId" :public-view="false" preview @close="preview = false" />
    </v-dialog>
    <v-dialog :model-value="!!draft" max-width="640" @update:model-value="draft = undefined">
      <v-card v-if="draft && config" class="pa-5">
        <h3 class="mb-4">{{ draft.id ? 'Edit' : 'New' }} announcement</h3>
        <v-alert v-if="error" type="error">{{ error }}</v-alert>
        <p>Do not include contact details, medical information or other private participant data.</p>
        <v-text-field v-model="draft.title" label="Title" maxlength="90" />
        <v-textarea v-model="draft.message" label="Message" maxlength="360" rows="3" counter />
        <v-select v-model="draft.priority" label="Priority" :items="['Normal','Important','Emergency']" />
        <v-select v-model="draft.raceId" label="Race (optional)" clearable :items="config.races" item-value="id" item-title="name" />
        <ScheduleInput v-model="start" @resolved="startValid = $event" :zone="zone" label="Start (optional)" />
        <v-checkbox v-model="noExpiry" label="No expiry" hide-details />
        <ScheduleInput v-if="!noExpiry" v-model="end" @resolved="endValid = $event" :zone="zone" label="Expiry (optional)" />
        <v-alert v-if="!scheduleValid" type="warning">Resolve local times and choose an expiry after the start, or select No expiry.</v-alert>
        <v-checkbox v-model="draft.active" label="Published on enabled screens" hide-details />
        <div class="actions">
          <v-btn color="primary" :disabled="busy || !scheduleValid || !draft.title.trim() || !draft.message.trim()" @click="submit({ ...draft, startsUtc: start || null, expiresUtc: noExpiry ? null : end })">Save announcement</v-btn>
          <v-btn variant="text" @click="draft = undefined">Cancel</v-btn>
        </div>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api } from '../../services/api'
import { labels, modes, tvPath, type TvConfig, type ManagedMessage } from '../../services/liveTv'
import { formatEventTime } from '../../services/eventTime'
import ScheduleInput from './ScheduleInput.vue'
import LiveTvScreen from './LiveTvScreen.vue'

const props = defineProps<{ eventId: string; zone: string }>()
const path = tvPath(props.eventId)
const config = ref<TvConfig>()
const settings = computed(() => config.value?.settings)
const published = ref(false)
const preview = ref(false)
const busy = ref(false)
const error = ref('')
const success = ref('')
const draft = ref<ManagedMessage>()
const start = ref('')
const end = ref('')
const startValid = ref(true)
const endValid = ref(true)
const noExpiry = ref(true)
const scheduleValid = computed(() => startValid.value && (noExpiry.value ||
  (endValid.value && !!end.value && Date.parse(end.value) > (start.value ? Date.parse(start.value) : Date.now()))))
const switches = [
  { key: 'automatic', label: 'Automatic rotation' }, { key: 'highlights', label: 'Finisher spotlights' },
  { key: 'priority', label: 'Prioritize important announcements' }, { key: 'branding', label: 'Show organizer branding' },
] as const
const valid = computed(() => {
  const s = settings.value
  return s && s.enabled.length && Number.isInteger(s.rotationSeconds) && s.rotationSeconds >= 5 &&
    s.rotationSeconds <= 300 && Number.isInteger(s.refreshSeconds) && s.refreshSeconds >= 15 && s.refreshSeconds <= 300
})
const urls = computed(() => [
  { name: 'organizer', href: location.origin + '/tv/' + props.eventId },
  ...(published.value ? [{ name: 'public', href: location.origin + '/public/events/' + props.eventId + '/live-tv' }] : []),
])
async function launch(url: string) {
  const tab = window.open('about:blank', '_blank')
  if (!tab) { error.value = 'Allow pop-ups for RaceBib or copy the display URL.'; return }
  try {
    tab.opener = null
    // A new tab inherits the opener's session storage. Never leave admin credentials on a TV.
    tab.sessionStorage.clear()
    if (url === urls.value[0]!.href) {
      const { data } = await api.post<{ secret: string }>(path + '/session')
      if (tab.closed || tab.location.href !== 'about:blank') return
      tab.sessionStorage.setItem('tv-view:' + props.eventId, data.secret)
    }
    tab.location.replace(url)
  } catch {
    tab.close()
    error.value = 'Could not open display. Check your session and access.'
  }
}
async function copy(url: string) {
  try { await navigator.clipboard.writeText(url); success.value = 'Display URL copied.' }
  catch { error.value = 'Select and copy the URL beside the button.' }
}
function date(value: string | null) { return value ? formatEventTime(value, props.zone) : '' }
function state(m: ManagedMessage) {
  if (!m.active) return 'Inactive'
  if (m.expiresUtc && Date.parse(m.expiresUtc) <= Date.now()) return 'Expired'
  return m.startsUtc && Date.parse(m.startsUtc) > Date.now() ? 'Scheduled' : 'Published'
}
function raceName(id: string | null) { return config.value?.races.find(r => r.id === id)?.name ?? 'All races' }
async function action(run: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = success.value = ''
  try { await run() }
  catch (e: unknown) {
    const reason = (e as { response?: { data?: unknown } }).response?.data
    error.value = typeof reason === 'string' ? reason : 'Could not update Live TV. Check your connection and access, then reload.'
  } finally { busy.value = false }
}
async function fetchConfig(messagesOnly = false) {
  const { data } = await api.get<TvConfig>(path)
  if (messagesOnly && config.value) config.value.messages = data.messages
  else { config.value = data; published.value = data.publicEnabled }
}
function load() { return action(() => fetchConfig()) }
onMounted(load)
function move(i: number, by: number) {
  const order = settings.value!.order
  order.splice(i + by, 0, ...order.splice(i, 1))
}
function restore() {
  config.value!.settings = JSON.parse(JSON.stringify(config.value!.defaults))
  config.value!.publicEnabled = false
  success.value = 'Defaults restored in the editor. Save to apply.'
}
function save() {
  return action(async () => {
    const { revision, publicEnabled, settings } = config.value!
    const { data } = await api.put(path, { revision, publicEnabled, settings })
    config.value!.revision = data.revision
    published.value = publicEnabled
    success.value = 'Configuration saved.'
  })
}
function edit(m?: ManagedMessage) {
  error.value = ''
  draft.value = m ? { ...m } : { id: '', revision: 0, title: '', message: '', raceId: null, active: false, priority: 'Normal',
    startsUtc: null, expiresUtc: null, createdUtc: '', modifiedUtc: '', createdBy: '', modifiedBy: '' }
  startValid.value = endValid.value = true
  noExpiry.value = !m?.expiresUtc
  start.value = m?.startsUtc ?? ''
  end.value = m?.expiresUtc ?? ''
}
function submit(m: ManagedMessage) {
  return action(async () => {
    if (m.id) await api.put(path + '/announcements/' + m.id, m)
    else await api.post(path + '/announcements', m)
    draft.value = undefined
    await fetchConfig(true)
  })
}
function retire(m: ManagedMessage) {
  if (confirm('Retire this announcement from all displays?')) void action(async () => {
    await api.delete(path + '/announcements/' + m.id, { params: { revision: m.revision } })
    await fetchConfig(true)
  })
}
</script>
<style scoped>
.tv-panel { display:grid; gap:1rem; margin-top:1.5rem; min-width:0; overflow-wrap:anywhere }
.columns,.pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:1.5rem }
.pair { gap:.75rem }
.mode { display:flex; align-items:center; border-bottom:1px solid #8884 }
.mode :deep(.v-checkbox) { flex:1 }
.actions { display:flex; flex-wrap:wrap; gap:.7rem; align-items:center }
.notice { padding:1rem 0; border-bottom:1px solid #8885 }
@media(max-width:760px){.columns{grid-template-columns:1fr}}
</style>
