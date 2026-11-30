<script setup>
defineProps({ name: { type: String, required: true } });
</script>
<template>
  <svg class="profile-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <template v-if="name === 'person'"><circle cx="12" cy="8" r="3.5" /><path d="M5 21v-2a7 7 0 0 1 14 0v2" /></template>
    <template v-else-if="name === 'clock'"><circle cx="12" cy="12" r="9" /><path d="M12 6v6l4 3" /></template>
    <path v-else-if="name === 'next'" d="m9 6 6 6-6 6" />
    <path v-else-if="name === 'check'" d="m5 12 4 4L19 6" />
    <template v-else-if="name === 'help'"><circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 0 1 5 .4c0 1.8-2.5 2-2.5 4M12 17h.01" /></template>
    <template v-else-if="name === 'info'"><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7h.01" /></template>
    <path v-else-if="name === 'logout'" d="M9 4H5v16h4m1-8h11m-4-4 4 4-4 4" />
  </svg>
</template>
