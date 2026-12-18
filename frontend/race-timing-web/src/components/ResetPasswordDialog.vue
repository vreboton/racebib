<template>
  <v-dialog :model-value="true" persistent max-width="520" aria-label="Reset password">
    <v-card title="Reset password">
      <v-card-text>
        <p class="mb-3">{{ user.email || user.displayName || user.id }}</p>
        <template v-if="saved">
          <v-alert type="success" variant="tonal">Password reset. Online sessions have been revoked.</v-alert>
          <p class="my-3">Share the temporary password privately. It expires in 24 hours. The user must change it in the web app before signing in.</p>
          <template v-if="generated">
            <p>Copy this password now. It will disappear when you close this dialog.</p>
            <code class="d-block pa-3 my-2 text-wrap" style="overflow-wrap:anywhere;user-select:all">{{ generated }}</code>
          </template>
        </template>
        <template v-else>
          <p>Resetting ends existing online sessions. Disconnected devices may keep using valid permits until expiry or reconnection. Pending observations are retained.</p>
          <v-radio-group v-model="method" :disabled="saving" class="mt-3" hide-details>
            <v-radio label="Generate a temporary password" value="generate" />
            <v-radio label="Enter a temporary password" value="manual" />
          </v-radio-group>
          <template v-if="method === 'manual'">
            <p class="my-3">Use 12–256 characters with uppercase, lowercase, a number and a symbol.</p>
            <v-text-field v-model="manual" type="password" label="Temporary password" autocomplete="new-password"
              maxlength="256" :disabled="saving" />
            <v-text-field v-model="confirm" type="password" label="Confirm temporary password" autocomplete="new-password"
              maxlength="256" :disabled="saving" :error-messages="confirm && manual !== confirm ? 'Passwords must match.' : ''" />
          </template>
          <v-alert v-if="error" type="error" variant="tonal">{{ error }}</v-alert>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn :disabled="saving" @click="emit('close', saved)">{{ saved ? 'Close' : 'Cancel' }}</v-btn>
        <v-btn v-if="!saved" color="primary" variant="flat" :loading="saving" :disabled="!ready" @click="reset">Reset Password</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { isAxiosError } from 'axios'
import { platformAdminApi, type PlatformUser } from '../services/platformAdmin'

const props = defineProps<{ user: PlatformUser }>()
const emit = defineEmits<{ close: [saved: boolean] }>()
const method = ref('generate')
const manual = ref('')
const confirm = ref('')
const generated = ref<string | null>(null)
const saving = ref(false)
const saved = ref(false)
const error = ref('')
const ready = computed(() => !saving.value && !saved.value &&
  (method.value === 'generate' || (manual.value.length >= 12 && manual.value === confirm.value)))

async function reset() {
  if (!ready.value) return
  saving.value = true
  error.value = ''
  try {
    const response = await platformAdminApi.resetPassword(props.user.id, method.value === 'manual' ? manual.value : undefined)
    generated.value = response.data.temporaryPassword
    saved.value = true
    manual.value = confirm.value = ''
  } catch (failure) {
    error.value = isAxiosError(failure) && failure.response?.status === 400
      ? 'Use a different password that meets the password policy.'
      : 'Could not confirm the reset. Check your permissions and connection.'
  } finally {
    saving.value = false
  }
}
</script>
