export function formatNzt(ms) {
  const fmt = new Intl.DateTimeFormat('en-NZ', {
    timeZone: 'Pacific/Auckland',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return fmt.format(new Date(ms)) + ' NZT';
}

export function formatPrice(v) {
  if (v == null || Number.isNaN(v)) return '-';
  return Number(v).toLocaleString('en-US', {
    minimumFractionDigits: v >= 100 ? 2 : 4,
    maximumFractionDigits: v >= 100 ? 2 : 4,
  });
}

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
