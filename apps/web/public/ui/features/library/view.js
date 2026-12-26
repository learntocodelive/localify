import { $, action, button, fmtBytes, fmtTime, icon, node, setArt, setTool, showToast, tool, trackCount } from '../../kit/controls.js';

export const library = `
<section id="tab-library">
  <div class="landscape">
    <div class="collection">
      <h1 id="collection-name">Your library</h1>
      <p id="collection-description" hidden></p>
      <div id="collection-count" role="status"></div>
      <div class="row" id="collection-controls">
        ${button('play-all', 'Play all', 'play', 'primary')}
        ${button('shuffle-all', 'Shuffle', 'shuffle')}
      </div>
    </div>
  </div>
  <div class="row between list-tools">
    <h2 id="list-title">All tracks</h2>
    <div class="row">
      ${tool('edit-playlist-btn', 'Edit playlist', 'edit')}
      ${tool('delete-playlist-btn', 'Delete playlist', 'trash')}
      ${button('upload-song-btn', 'Upload', 'upload', 'plain')}
      ${button('download-all-btn', 'Download all', 'download', 'plain')}
    </div>
  </div>
  <div id="library-msg" class="inline-msg" role="status" hidden></div>
  <div class="track-grid column-labels" aria-hidden="true" id="column-labels">
    <span class="number">#</span><span>Title</span><span class="album">Album</span>
    <span class="genre">Genre</span><span class="duration">${icon('time')}</span>
  </div>
  <div id="library-results"><div id="track-list"></div></div>
  <button id="more-tracks" class="btn" type="button" hidden>Show more tracks</button>
</section>`;

function playlistChoices(playlists, items, select, selectedId) {
  const counts = new Map();
  for (const item of items) counts.set(item.playlist_id, (counts.get(item.playlist_id) || 0) + 1);
  return playlists.map((pl, i) => {
    const btn = action('', () => select(pl), 'playlist');
    btn.dataset.color = i % 5;
    btn.append(node('span', 'truncate', pl.name), node('span', 'small muted', counts.get(pl.id) || '0'));
    if (selectedId !== undefined) btn.ariaPressed = String(selectedId === pl.id);
    return btn;
  });
}

function updatePlaylistEdges() {
  const list = $('playlist-row');
  list.classList.toggle('fade-left', list.scrollLeft > 1);
  list.classList.toggle('fade-right', list.scrollWidth - list.clientWidth - list.scrollLeft > 1);
}

let playlistObserver;
export function renderPlaylists(playlists, items, selectedId, select) {
  const list = $('playlist-row');
  const focused = list.contains(document.activeElement);
  if (!playlistObserver && 'ResizeObserver' in window) {
    playlistObserver = new ResizeObserver(updatePlaylistEdges);
    playlistObserver.observe(list);
    list.onscroll = updatePlaylistEdges;
  }
  const buttons = playlistChoices(playlists, items, select, selectedId);
  if (buttons.length) {
    const all = action('All tracks', () => select(null), 'playlist all', 'library');
    all.ariaPressed = String(!selectedId);
    list.replaceChildren(all, ...buttons);
    const selected = list.querySelector('[aria-pressed=true]');
    if (selected && (focused || selectedId)) {
      if (focused) selected.focus({ preventScroll: true });
      // Only move the horizontal strip, never the whole page during a sync.
      if (list.scrollWidth > list.clientWidth) {
        const offset = selected.getBoundingClientRect().left - list.getBoundingClientRect().left;
        list.scrollLeft += offset - (list.clientWidth - selected.offsetWidth) / 2;
      }
    }
    updatePlaylistEdges();
  } else {
    list.replaceChildren(action('Create playlist', () => $('new-playlist-btn').click(), 'playlist create', 'plus'));
  }
}

function renderHeading(rows, playlist, query) {
  const name = playlist?.name || 'Your library';
  $('collection-name').textContent = $('collection-name').title = name;
  $('collection-description').textContent = playlist?.description || '';
  $('collection-description').hidden = !playlist?.description;
  const minutes = Math.round(rows.reduce((n, { track }) => n + (Number(track.duration_ms) || 0), 0) / 60000);
  const duration = minutes >= 60 ? Math.floor(minutes / 60) + ' hr ' + minutes % 60 + ' min' : minutes + ' min';
  $('collection-count').textContent = trackCount(rows.length) + (minutes ? ' · ' + duration : '');
  $('list-title').textContent = query ? 'Search results' : playlist ? 'Tracks' : 'All tracks';
  $('edit-playlist-btn').hidden = $('delete-playlist-btn').hidden = !playlist;
  $('column-labels').hidden = $('collection-controls').hidden = $('download-all-btn').hidden = !rows.length;
}

function emptyState(query, playlist, reset, onUpload) {
  const el = node('div', 'empty-state');
  el.innerHTML = icon(query ? 'search' : 'note');
  const [title, description, label] = query
    ? ['No matches', 'Try another song, artist, album, genre or mood.', 'Clear search']
    : playlist
      ? ['This playlist is empty', 'Open a track’s menu in your library and choose “Add to playlist”.', 'Browse library']
      : ['Add your first track', 'Upload a song right here and leave details blank if you want your agent to fill them in later.', 'Upload song'];
  el.append(node('h2', '', title), node('p', 'muted', description));
  if (!query && !playlist) {
    el.append(action(label, onUpload || reset, 'btn primary', 'upload'));
    const command = 'pnpm run cli import "/path/to/song.flac"';
    const example = node('div', 'example');
    example.append(node('code', '', command));
    if (navigator.clipboard) {
      const copy = action('', async () => {
        try {
          await navigator.clipboard.writeText(command);
          showToast('Import command copied.');
        } catch {
          showToast('Select the command to copy it.');
        }
      }, 'tool', 'copy');
      copy.title = copy.ariaLabel = 'Copy import command';
      example.append(copy);
    }
    el.append(node('p', 'muted small', 'Or import and transcode from your computer:'), example);
    return el;
  }
  el.append(action(label, reset, 'btn', query ? 'close' : 'library'));
  return el;
}

export function downloadProgress(status = {}) {
  const totalBytes = Number.isFinite(status.totalBytes) && status.totalBytes > 0 ? status.totalBytes : null;
  if (totalBytes !== null) {
    const rawDone = status.state === 'COMPLETE' ? totalBytes : (Number(status.bytesDone) || 0);
    const bytesDone = Math.max(0, Math.min(totalBytes, rawDone));
    const remainingBytes = Math.max(0, totalBytes - bytesDone);
    const pct = Math.min(100, Math.round((100 * bytesDone) / totalBytes));
    return { pct, bytesDone, totalBytes, remainingBytes, hasBytes: true };
  }
  if (status.totalSlices > 0) {
    const pct = Math.min(100, Math.round((100 * (status.cachedSlices || 0)) / status.totalSlices));
    return { pct, bytesDone: 0, totalBytes: null, remainingBytes: null, hasBytes: false };
  }
  return {
    pct: status.state === 'COMPLETE' ? 100 : 0,
    bytesDone: 0,
    totalBytes: null,
    remainingBytes: null,
    hasBytes: false,
  };
}

export function downloadLabel(status) {
  const p = downloadProgress(status);
  if (status.active) {
    if (p.hasBytes) {
      return `Downloading · ${p.pct}% (${fmtBytes(p.bytesDone)} / ${fmtBytes(p.totalBytes)} · ${fmtBytes(p.remainingBytes)} left)`;
    }
    if (status.totalSlices > 0) return `Downloading · ${p.pct}%`;
    return 'Downloading';
  }
  if (status.queued) return 'Queued';
  if (status.state === 'PARTIAL') {
    if (p.hasBytes) return `Partly downloaded · ${p.pct}% (${fmtBytes(p.remainingBytes)} left)`;
    if (status.totalSlices > 0) return `Partly downloaded · ${p.pct}%`;
    return 'Partly downloaded';
  }
  return { COMPLETE: 'Downloaded', FAILED: 'Download failed' }[status.state] || 'Not downloaded';
}

const mediaRows = new Map();
const trackRows = new Map();
let currentId;
let playing = false;

export function updateDownload(status) {
  if (!mediaRows.has(status.mediaId)) return;
  const p = downloadProgress(status);
  const busy = Boolean(status.active || status.queued);
  const done = status.state === 'COMPLETE';
  const partial = status.state === 'PARTIAL';
  const glyph = busy ? 'close' : done ? 'saved' : status.state === 'FAILED' ? 'sync' : 'download';
  const showMeta = busy || partial;
  const dlState = busy ? 'busy' : status.state;
  const widthPct = (busy && status.active) || partial ? p.pct : 0;

  let metaText = '';
  if (status.active) {
    metaText = p.hasBytes
      ? `${p.pct}% · ${fmtBytes(p.bytesDone)} / ${fmtBytes(p.totalBytes)} · ${fmtBytes(p.remainingBytes)} left`
      : status.totalSlices > 0 ? `Downloading · ${p.pct}%` : 'Downloading…';
  } else if (status.queued) {
    metaText = p.hasBytes ? `Queued · ${fmtBytes(p.totalBytes)}` : 'Queued';
  } else if (partial) {
    metaText = p.hasBytes
      ? `${p.pct}% downloaded · ${fmtBytes(p.remainingBytes)} left`
      : status.totalSlices > 0 ? `Partly downloaded · ${p.pct}%` : 'Partly downloaded';
  }

  for (const row of mediaRows.get(status.mediaId) || []) {
    const btn = row.querySelector('.download');
    const text = status.active
      ? (p.hasBytes
          ? `Downloading · ${p.pct}% · ${fmtBytes(p.remainingBytes)} left · Cancel`
          : `Downloading · ${p.pct}% · Cancel`)
      : status.queued
        ? 'Queued · Cancel'
        : done
          ? 'Downloaded · Remove download'
          : status.state === 'FAILED'
            ? 'Retry download'
            : partial
              ? (p.hasBytes ? `Finish download · ${fmtBytes(p.remainingBytes)} left` : 'Finish download')
              : 'Download';
    setTool(btn, text + ' · ' + row.querySelector('strong').textContent, glyph);
    btn.dataset.state = dlState;
    row.dataset.dlState = dlState;
    row.classList.toggle('has-dl-meta', showMeta);
    row.querySelector('.track-progress').style.width = widthPct + '%';
    const rowBar = row.querySelector('.track-row-progress');
    if (rowBar) rowBar.style.width = widthPct + '%';
    const meta = row.querySelector('.track-download-meta');
    if (meta) {
      meta.hidden = !showMeta;
      meta.textContent = metaText;
    }
  }
}

function highlight(row, active) {
  row.classList.toggle('active', active);
  const pause = active && playing;
  row.querySelector('.sr-only').textContent = pause ? 'Pause ' : 'Play ';
  row.querySelector('.overlay').innerHTML = icon(pause ? 'pause' : 'play');
}

export function updatePlaying(id, active) {
  if (id === currentId && playing === active) return;
  for (const row of trackRows.get(currentId) || []) highlight(row, false);
  currentId = id;
  playing = active;
  for (const row of trackRows.get(id) || []) highlight(row, true);
}

function indexRow(map, key, row) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(row);
}

let rowTemplate;
function trackRow() {
  if (rowTemplate) return rowTemplate.cloneNode(true);
  const row = node('div', 'track-row track-grid');
  row.innerHTML = `
    <button class="track-main" type="button">
      <span class="sr-only"></span><span class="number" aria-hidden="true"></span>
      <span class="cover"><img loading="lazy" alt=""><span class="overlay"></span><span class="track-progress"></span></span>
      <span class="track-info"><strong class="truncate"></strong><span class="artist truncate"></span><span class="track-download-meta truncate tabular" hidden></span></span>
    </button>
    <span class="album truncate"></span><span class="genre truncate"></span>
    <span class="duration"></span>
    <button type="button" class="tool download"></button>
    <button type="button" class="tool more" aria-haspopup="dialog">${icon('more')}</button>
    <span class="track-row-progress" aria-hidden="true"></span>`;
  rowTemplate = row.cloneNode(true);
  return row;
}

// Render long lists in pages. The full filtered set still drives playback and downloads.
const PAGE_SIZE = 32;
let nextPageObserver;
let lastCollection;

function bindPaging() {
  if (nextPageObserver || !('IntersectionObserver' in window)) return;
  nextPageObserver = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting) && !$('more-tracks').hidden) {
      $('more-tracks').click();
    }
  }, { rootMargin: '800px' });
  nextPageObserver.observe($('more-tracks'));
}

export function renderLibrary({ rows, playlist, query, getStatus, reset, onUpload }) {
  renderHeading(rows, playlist, query);
  const list = $('track-list');
  const more = $('more-tracks');
  bindPaging();
  const collection = JSON.stringify([playlist?.id, query]);
  const limit = lastCollection === collection ? Math.max(list.childElementCount, PAGE_SIZE) : PAGE_SIZE;
  lastCollection = collection;
  more.hidden = rows.length <= limit;
  more.onclick = () => {
    const start = list.childElementCount;
    const end = Math.min(rows.length, start + PAGE_SIZE);
    renderPage(list, rows, start, end, getStatus);
    if (document.activeElement === more) list.children[start]?.querySelector('.track-main').focus();
    more.hidden = end === rows.length;
  };
  trackRows.clear();
  mediaRows.clear();
  if (!rows.length) {
    list.replaceChildren(emptyState(query, playlist, reset, onUpload));
    return;
  }
  renderPage(list, rows, 0, Math.min(limit, rows.length), getStatus);
}

function renderPage(list, rows, start, end, getStatus) {
  const old = new Map(start ? [] : Array.from(list.children, el => [el.dataset.key, el]));
  const ordered = [];
  const mediaIds = new Set();
  const appended = document.createDocumentFragment();
  for (let index = start; index < end; index++) {
    const { track, item } = rows[index];
    const key = item ? 'item-' + item.id : 'track-' + track.id;
    const row = old.get(key) || trackRow();
    old.delete(key);
    row.dataset.key = key;
    row.dataset.index = index;
    row.querySelector('.number').textContent = index + 1;
    setArt(row.querySelector('img'), track);
    row.querySelector('strong').textContent = track.title || 'Untitled track';
    row.querySelector('.artist').textContent = track.artist || 'Unknown artist';
    row.querySelector('.album').textContent = track.album || '—';
    row.querySelector('.genre').textContent = track.genre || '—';
    row.querySelector('.duration').textContent = fmtTime(track.duration_ms / 1000);
    row.querySelector('.more').ariaLabel = 'More options for ' + (track.title || 'Untitled track');
    highlight(row, currentId === track.id);
    indexRow(trackRows, track.id, row);
    indexRow(mediaRows, track.media_id, row);
    mediaIds.add(track.media_id);
    ordered.push(row);
    if (!row.parentNode) appended.append(row);
  }
  for (const el of old.values()) el.remove();
  list.append(appended);
  if (!start) {
    ordered.forEach((el, i) => {
      if (list.children[i] !== el) list.insertBefore(el, list.children[i]);
    });
  }
  for (const mediaId of mediaIds) updateDownload(getStatus(mediaId));
}

export function showPlaylistChoices(track, playlists, items, select) {
  $('add-pl-track-name').textContent = `${track.title} — ${track.artist || 'Unknown artist'}`;
  $('add-pl-list').replaceChildren(...playlistChoices(playlists, items, select));
  $('add-to-playlist-modal').showModal();
}
