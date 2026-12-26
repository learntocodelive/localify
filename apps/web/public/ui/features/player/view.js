import { $, action, fmtTime, node, setArt, setTool, status, toggle, tool, trackCount } from '../../kit/controls.js';
import { downloadLabel, updatePlaying } from '../library/view.js';

function transport(prefix) {
  return `<div class="transport">
    ${tool(prefix + 'shuffle', 'Shuffle', 'shuffle', 'extra')}
    ${tool(prefix + 'prev', 'Previous track', 'prev', 'previous')}
    ${tool(prefix + 'play', 'Play', 'play', 'play-circle')}
    ${tool(prefix + 'next', 'Next track', 'next')}
    ${tool(prefix + 'repeat', 'Repeat', 'repeat', 'extra')}
  </div>`;
}

function seek(prefix) {
  return `<div class="seek">
    <span id="${prefix}time-current">0:00</span>
    <input type="range" class="seek-range" id="${prefix}seek-bar" min="0" max="100" step="0.1" value="0" aria-label="Seek position">
    <span id="${prefix}time-total">0:00</span>
  </div>`;
}

export const playerViews = `
<section id="mini-player" aria-label="Now playing">
  <div id="mini-progress-fill"></div>
  <button id="mini-expand-btn" type="button" title="Open player" aria-haspopup="dialog">
    <img id="mini-art" alt="">
    <span><strong class="truncate" id="mini-title"></strong><span class="truncate muted" id="mini-artist"></span></span>
  </button>
  <div class="dock-controls">${transport('mini-')}${seek('mini-')}</div>
  <div class="volume">
    ${tool('queue-btn', 'Open queue', 'queue')}
    ${tool('mute-btn', 'Mute', 'volume')}
    <input id="volume" type="range" min="0" max="1" step="0.01" value="1" aria-label="Volume">
  </div>
</section>
<dialog id="player-sheet" aria-label="Now playing">
  <div class="sheet-inner">
    <div class="row between"><h2>Now playing</h2>${tool('sheet-close-btn', 'Close player', 'close')}</div>
    <img id="sheet-cover" alt="">
    <div class="sheet-meta">
      <h2 id="sheet-title"></h2><div class="muted" id="sheet-artist"></div>
      <div id="sheet-badges" class="small muted"></div>
    </div>
    <div class="row small muted between"><span id="sheet-state-pill"></span><span id="sheet-cache-pill"></span></div>
    <div id="player-error-banner" class="inline-msg err" role="alert" hidden></div>
    ${seek('')}${transport('btn-')}
    <details id="queue-panel" open>
      <summary>Play queue <span id="queue-count" class="muted small"></span></summary>
      <div id="queue-preview"></div>
      <div class="row between" id="queue-pages" hidden>
        ${tool('queue-earlier', 'Previous queue page', 'prev')}
        <span class="small muted tabular" id="queue-position" role="status"></span>
        ${tool('queue-later', 'Next queue page', 'next')}
      </div>
    </details>
    ${toggle('autoplay-toggle', 'Autoplay', 'Keep listening to similar songs when the queue ends.')}
    <details>
      <summary>Sleep timer <span id="sleep-status" class="muted small">Off</span></summary>
      <div class="row">
        ${['off', '15', '30', '45', '60', 'end-of-track'].map(value =>
          `<button type="button" class="btn" data-sleep="${value}">${value === 'off' ? 'Off' : value === 'end-of-track' ? 'End of track' : value + 'm'}</button>`).join('')}
      </div>
      <form id="sleep-custom-form" class="row">
        <input id="sleep-custom-min" class="input" aria-label="Custom minutes" type="number" min="1" max="480" required placeholder="Custom minutes">
        <button class="btn" type="submit">Set</button>
      </form>
    </details>
  </div>
</dialog>`;

export function renderSleepStatus(sleep) {
  const seconds = Math.ceil((sleep?.remainingMs || 0) / 1000);
  $('sleep-status').textContent = !sleep?.active ? 'Off' : sleep.mode === 'end-of-track' ? 'End of track' : fmtTime(seconds);
}

export function updateCacheBadge(st) {
  $('sheet-cache-pill').textContent = st ? downloadLabel(st) : '';
}

export function paintRange(input) {
  input.style.setProperty('--progress', 100 * input.value / Number(input.max) + '%');
}

export function renderVolume(audio) {
  const silent = audio.muted || !audio.volume;
  $('volume').value = audio.muted ? 0 : audio.volume;
  paintRange($('volume'));
  setTool($('mute-btn'), silent ? 'Unmute' : 'Mute', silent ? 'muted' : 'volume');
}

const QUEUE_PAGE_SIZE = 30;
let queueTracks;
let byId;
function renderQueue(snap, tracks, play) {
  const size = QUEUE_PAGE_SIZE;
  const page = Math.max(0, Math.floor(snap.currentIndex / size));
  const list = $('queue-preview');
  if (queueTracks !== tracks) {
    queueTracks = tracks;
    byId = new Map(tracks.map(t => [t.id, t]));
  }
  $('queue-count').textContent = trackCount(snap.queue.length);
  $('queue-pages').hidden = snap.queue.length <= size;
  function showPage(number) {
    const start = number * size;
    const end = Math.min(snap.queue.length, start + size);
    $('queue-position').textContent = `${start + 1}–${end} of ${snap.queue.length}`;
    $('queue-earlier').disabled = !start;
    $('queue-later').disabled = end >= snap.queue.length;
    $('queue-earlier').onclick = () => showPage(number - 1);
    $('queue-later').onclick = () => showPage(number + 1);
    const rows = snap.queue.slice(start, end).map((id, index) => {
      const track = byId.get(id);
      if (!track) return null;
      const btn = action('', () => play(track), 'queue-item');
      btn.ariaCurrent = String(start + index === snap.currentIndex);
      btn.append(node('span', 'truncate', track.title + ' · ' + (track.artist || 'Unknown artist')),
        node('span', 'small tabular', fmtTime(track.duration_ms / 1000)));
      return btn;
    }).filter(Boolean);
    list.replaceChildren(...rows);
    list.scrollTop = number === page ? Math.max(0, (snap.currentIndex - start - 1) * 44) : 0;
  }
  showPage(page);
}

export function isPlaying(snap) {
  return ['PLAYING', 'PREPARING', 'BUFFERING', 'RESUMING'].includes(snap.state);
}

function setText(el, value) {
  if (el.firstChild) {
    if (el.firstChild.nodeValue !== value) el.firstChild.nodeValue = value;
  } else if (value) {
    el.textContent = value;
  }
}

let previous;
let previousTracks;
let displayedQueue;
const seekState = {
  '': { time: -1, duration: -1, elapsed: '', total: '' },
  'mini-': { time: -1, duration: -1, elapsed: '', total: '' },
};
function updateSeek(prefix, currentTime, duration, elapsed, total) {
  const prev = seekState[prefix];
  const bar = $(prefix + 'seek-bar');
  if (prev.duration !== duration) {
    bar.disabled = !duration;
    bar.max = duration || 100;
    setText($(prefix + 'time-total'), total);
  }
  if (prev.time !== currentTime || prev.duration !== duration) {
    bar.value = currentTime || 0;
    paintRange(bar);
  }
  if (prev.elapsed !== elapsed || prev.total !== total) {
    bar.ariaValueText = elapsed + ' of ' + total;
    setText($(prefix + 'time-current'), elapsed);
  }
  prev.time = currentTime;
  prev.duration = duration;
  prev.elapsed = elapsed;
  prev.total = total;
}

export function renderPlayer(snap, tracks, seeking, play, moods, getStatus) {
  const track = snap.currentTrack;
  const active = isPlaying(snap);
  const sheetOpen = Boolean($('player-sheet').open);
  const timeChanged = !previous || previous.currentTime !== snap.currentTime || previous.duration !== snap.duration;
  const sheetStale = sheetOpen && (seekState[''].time !== snap.currentTime || seekState[''].duration !== snap.duration);
  if (!seeking && (timeChanged || sheetStale)) {
    const duration = snap.duration || 0;
    const currentTime = snap.currentTime || 0;
    const elapsed = fmtTime(currentTime);
    const total = fmtTime(duration);
    if (!previous || sheetOpen) updateSeek('', currentTime, duration, elapsed, total);
    if (timeChanged) {
      updateSeek('mini-', currentTime, duration, elapsed, total);
      const ratio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
      const fill = $('mini-progress-fill');
      const transform = `scaleX(${ratio.toFixed(4)})`;
      if (fill.style.transform !== transform) fill.style.transform = transform;
    }
  }

  if (sheetOpen && (queueTracks !== tracks || displayedQueue?.queue !== snap.queue ||
      displayedQueue?.currentIndex !== snap.currentIndex)) {
    renderQueue(snap, tracks, play);
    displayedQueue = snap;
  }
  if (previousTracks !== tracks || previous?.currentTrack !== track || previous?.state !== snap.state ||
      previous?.error !== snap.error || !previous) {
    const title = track ? track.title || 'Untitled track' : 'Nothing playing';
    const artist = track ? track.artist || 'Unknown artist' : 'Choose a track to start';
    $('mini-title').textContent = $('sheet-title').textContent = title;
    $('mini-artist').textContent = snap.error || artist;
    $('sheet-artist').textContent = [artist, track?.album].filter(Boolean).join(' · ');
    $('sheet-badges').textContent = track ? [track.genre, ...moods(track).slice(0, 4)].filter(Boolean).join(' · ') : '';
    $('sheet-state-pill').textContent = snap.state[0] + snap.state.slice(1).toLowerCase().replaceAll('_', ' ');
    status('player-error-banner', snap.error, 'err');
    setArt($('mini-art'), track);
    setArt($('sheet-cover'), track);
    updatePlaying(snap.currentTrackId, active);
    updateCacheBadge(track && getStatus(track.media_id));
    $('mini-player').hidden = !tracks.length && !track;
    $('queue-btn').disabled = !snap.queue.length;
    for (const prefix of ['btn-', 'mini-']) {
      setTool($(prefix + 'play'), active ? 'Pause' : 'Play', active ? 'pause' : 'play');
      $(prefix + 'prev').disabled = $(prefix + 'next').disabled = !track;
    }
  }
  if (previous?.repeat !== snap.repeat || previous?.shuffle !== snap.shuffle) {
    for (const prefix of ['btn-', 'mini-']) {
      $(prefix + 'shuffle').ariaPressed = String(snap.shuffle);
      const repeat = $(prefix + 'repeat');
      repeat.ariaPressed = String(snap.repeat !== 'off');
      repeat.title = repeat.ariaLabel = 'Repeat ' + snap.repeat;
      repeat.dataset.mode = snap.repeat;
    }
  }
  if (previous?.autoplay !== snap.autoplay) $('autoplay-toggle').checked = snap.autoplay;
  if (previous?.sleepTimer.mode !== snap.sleepTimer.mode ||
      previous?.sleepTimer.deadlineMs !== snap.sleepTimer.deadlineMs) {
    renderSleepStatus(snap.sleepTimer);
  }
  previous = snap;
  previousTracks = tracks;
}

export function bindSleepPresets(select) {
  for (const btn of document.querySelectorAll('[data-sleep]')) {
    btn.onclick = () => select(btn.dataset.sleep);
  }
}
