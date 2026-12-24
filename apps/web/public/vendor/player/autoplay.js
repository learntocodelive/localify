/**
 * Local tag-based Autoplay recommendation engine.
 * Pure, deterministic scoring given track metadata, recent history, and offline cache state.
 */

function normalizeTag(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

export function extractMoods(track) {
  if (!track) return [];
  if (Array.isArray(track.moods)) {
    return track.moods.map(normalizeTag).filter(Boolean);
  }
  if (typeof track.mood_json === 'string' && track.mood_json.trim()) {
    try {
      const parsed = JSON.parse(track.mood_json);
      if (Array.isArray(parsed)) return parsed.map(normalizeTag).filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Scores a candidate track against a reference seed track.
 */
export function scoreAutoplayCandidate(seed, candidate, { offlineOnly = false, isCached = false } = {}) {
  let score = 0;

  // Mood overlap (highest signal)
  const seedMoods = new Set(extractMoods(seed));
  const candMoods = extractMoods(candidate);
  if (seedMoods.size > 0 && candMoods.length > 0) {
    let overlap = 0;
    for (const m of candMoods) {
      if (seedMoods.has(m)) overlap += 1;
    }
    score += overlap * 3.0;
  }

  // Genre match
  const seedGenre = normalizeTag(seed?.genre);
  const candGenre = normalizeTag(candidate?.genre);
  if (seedGenre && candGenre && seedGenre === candGenre) {
    score += 2.5;
  }

  // Energy proximity (0..1)
  if (typeof seed?.energy === 'number' && typeof candidate?.energy === 'number') {
    const diff = Math.abs(seed.energy - candidate.energy);
    score += Math.max(0, 2.0 * (1 - diff));
  }

  // Artist affinity (moderate — encourages cohesive radio without looping solely one artist)
  const seedArtist = normalizeTag(seed?.artist);
  const candArtist = normalizeTag(candidate?.artist);
  if (seedArtist && candArtist && seedArtist === candArtist) {
    score += 1.5;
  }

  // Slight BPM proximity bonus
  if (typeof seed?.bpm === 'number' && typeof candidate?.bpm === 'number' && seed.bpm > 0) {
    const bpmDiff = Math.abs(seed.bpm - candidate.bpm) / seed.bpm;
    if (bpmDiff <= 0.25) {
      score += 0.75 * (1 - bpmDiff / 0.25);
    }
  }

  // When offline, strongly prefer cached tracks so playback keeps going seamlessly
  if (offlineOnly) {
    score += isCached ? 100 : -100;
  } else if (isCached) {
    score += 0.15;
  }

  return score;
}

/**
 * Picks the next autoplay track from `libraryTracks`.
 * - Excludes the current track and recently played tracks (unless library is exhausted).
 * - Strongly prefers cached tracks when `offlineOnly` is true; if offline and zero cached
 *   candidates remain outside recent history, falls back to cached tracks even if recent.
 */
export function pickAutoplayNext({
  seedTrack,
  libraryTracks,
  recentTrackIds = [],
  offlineOnly = false,
  isCachedFn = () => false,
  rng = Math.random,
} = {}) {
  if (!Array.isArray(libraryTracks) || libraryTracks.length === 0) return null;

  const currentId = seedTrack?.id ?? null;
  const recentSet = new Set(recentTrackIds);
  if (currentId) recentSet.add(currentId);

  const checkCached = (t) => {
    try {
      return Boolean(isCachedFn(t));
    } catch {
      return false;
    }
  };

  let pool = libraryTracks.filter((t) => t && t.id !== currentId && !recentSet.has(t.id));

  // If offline and the non-recent pool has no cached tracks, allow cached recent tracks (not current)
  if (offlineOnly) {
    const cachedInPool = pool.filter(checkCached);
    if (cachedInPool.length > 0) {
      pool = cachedInPool;
    } else {
      const anyCached = libraryTracks.filter((t) => t && t.id !== currentId && checkCached(t));
      if (anyCached.length > 0) {
        pool = anyCached;
      } else {
        return null;
      }
    }
  } else if (pool.length === 0) {
    // Library fully played recently — recycle oldest tracks except current
    pool = libraryTracks.filter((t) => t && t.id !== currentId);
    if (pool.length === 0) return null;
  }

  const scored = pool.map((track) => ({
    track,
    score: scoreAutoplayCandidate(seedTrack, track, {
      offlineOnly,
      isCached: checkCached(track),
    }),
  }));

  scored.sort((a, b) => b.score - a.score || String(a.track.id).localeCompare(String(b.track.id)));

  // Pick randomly among top-scoring ties / near-ties for natural variety
  const bestScore = scored[0].score;
  const topBand = scored.filter((item) => item.score >= bestScore - 0.5);
  const idx = Math.min(topBand.length - 1, Math.floor(rng() * topBand.length));
  return topBand[idx]?.track || null;
}
