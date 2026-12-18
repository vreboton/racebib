<template>
  <LiveTvScreen :key="route.path" :event-id="String(route.params.id)" :public-view="route.name === 'public-tv'" />
</template>
<script setup lang="ts">
import { useRoute } from 'vue-router'
import LiveTvScreen from '../components/events/LiveTvScreen.vue'
const route = useRoute()
</script>
