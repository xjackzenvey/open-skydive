const paths = {
  back: '<path d="m10 5-7 7 7 7M3 12h18"/>',
  next: '<path d="m9 5 7 7-7 7"/>',
  logo: '<path fill="currentColor" stroke="none" d="M2 11.4C2.4 5.8 6.5 2.2 12 2.2S21.6 5.8 22 11.4c-2.3-1.9-4.5-1.6-6.5 0-2.1-1.9-4.8-1.9-7 0-2-1.6-4.3-1.9-6.5 0Z"/><path d="m3.2 13 7.6 7.3a1.6 1.6 0 0 0 2.4 0l7.6-7.3M9 13l3 7 3-7"/>',
  display: '<rect x="2" y="4" width="20" height="14" rx="2.8"/><path d="M8 21h8M12 18v3"/>',
  ridge: '<path d="m1 19 9-15 5 8 2-3 6 10ZM7 10l3 2 2-3"/>',
  reset: '<path d="M3 5v6h6M3.5 10a8.5 8.5 0 1 1 1.8 8"/>',
  star: '<path d="m12 2 3.2 6.5 7.1 1-5.1 5 1.2 7L12 18.2l-6.4 3.3 1.2-7-5.1-5 7.1-1Z"/>',
  mic: '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/>',
  up: '<path d="M12 20V4m-7 7 7-7 7 7"/>',
  single: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
  dual: '<circle cx="8" cy="12" r="6.5"/><circle cx="16" cy="12" r="6.5"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="3" stroke="none" fill="currentColor"/>',
  circle: '<path d="M16 4c-6-1-14 4-14 10 0 4 4 6 8 6 6 0 12-5 12-10 0-4-7-6-11-2"/>',
  type: '<path d="M4 8V5h16v3M12 5v15m-3 0h6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
  pointer:
    '<path d="M3 2.2 21 12q.9.5-.2.9l-7.1 1.2-3.4 6.8q-.4.8-.8-.1Z" fill="currentColor" stroke="white" stroke-width="1.3"/>',
  tune: '<path d="M3 7h3m4 0h11M3 17h11m4 0h3"/><circle cx="8" cy="7" r="2.3"/><circle cx="16" cy="17" r="2.3"/>',
  eraser:
    '<path d="m3 13 10-10a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-9 9H8l-5-4a2 2 0 0 1 0-3ZM7 9l9 8M11 20h10"/>',
  play: '<path d="M7 4v16l13-8Z" fill="currentColor"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  drag: '<path stroke-width="3" d="M8 6h.1M16 6h.1M8 12h.1M16 12h.1M8 18h.1M16 18h.1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
}
export function icons() {
  for (const el of document.querySelectorAll('[data-icon]')) {
    el.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none">' +
      paths[el.dataset.icon] +
      '</svg>'
  }
}
