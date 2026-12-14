// Shared hashrate-based difficulty retarget (used by the KawPoW lane; the SHA/Scrypt server has the same rule inline).
/** @returns {number|null} the new difficulty, or null to keep the current one */
export function nextDifficulty({ diff, credited, elapsedMs, targetPerMin = 15, min = 0.001, max = 2 ** 32, cap = Infinity, maxStep = 16 }) {
  if (!(credited > 0) || !(elapsedMs > 0)) return null;
  const want = (credited / (elapsedMs / 60000)) / targetPerMin;
  const ratio = Math.min(maxStep, Math.max(1 / maxStep, want / diff));
  if (ratio > 0.8 && ratio < 1.25) return null;
  const nd = Math.min(cap, max, Math.max(min, diff * ratio));
  return Math.abs(nd - diff) / diff < 0.05 ? null : nd;
}
