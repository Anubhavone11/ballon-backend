exports.normalizePhone = (raw) => {
  const clean = String(raw || '').replace(/\D/g, '');
  if (clean.length === 10) return `91${clean}`;
  if (clean.length === 11 && clean.startsWith('0')) return `91${clean.slice(1)}`;
  return clean;
};