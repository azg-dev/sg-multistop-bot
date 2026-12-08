// Singapore wall-clock parts for the OneMap routing API (date MM-DD-YYYY,
// time HH:MM:SS). Singapore is a fixed UTC+8 with no DST, so this is plain
// arithmetic; no Intl/timezone database needed inside the V8 isolate.

export function sgParts(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  return {
    date: `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${d.getUTCFullYear()}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
  };
}
