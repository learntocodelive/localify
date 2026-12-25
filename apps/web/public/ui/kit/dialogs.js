import { $, action, button, node, tool } from './controls.js';

export const dialogs = `
<!-- Create / Edit playlist Modal -->
<dialog id="playlist-modal" aria-labelledby="playlist-modal-title">
  <div class="modal-card">
    <div class="row between">
      <h2 id="playlist-modal-title">New playlist</h2>
      ${tool('playlist-modal-close', 'Close', 'close')}
    </div>
    <form id="playlist-form" class="modal-form">
      <label class="field">
        <span class="small muted">Name</span>
        <input id="pl-name" class="input" type="text" maxlength="120" required placeholder="Late night drives" />
      </label>
      <label class="field">
        <span class="small muted">Description (optional)</span>
        <textarea id="pl-desc" class="input" rows="2" maxlength="500" placeholder="Optional notes…"></textarea>
      </label>
      <div id="playlist-form-msg" role="alert" class="inline-msg err" hidden></div>
      <div class="row between">
        <button id="playlist-modal-cancel" class="btn" type="button">Cancel</button>
        <button id="playlist-modal-save" class="btn primary" type="submit">Save playlist</button>
      </div>
    </form>
  </div>
</dialog>

<!-- Add Track to Playlist Modal -->
<dialog id="add-to-playlist-modal" aria-labelledby="add-pl-modal-title">
  <div class="modal-card">
    <div class="row between">
      <h2 id="add-pl-modal-title">Add to playlist</h2>
      ${tool('add-pl-modal-close', 'Close', 'close')}
    </div>
    <div id="add-pl-track-name" class="muted small"></div>
    ${button('add-pl-new', 'New playlist', 'plus')}
    <div id="add-pl-list" class="modal-list"></div>
  </div>
</dialog>

<!-- Track Metadata Editor Modal -->
<dialog id="track-modal" aria-labelledby="track-modal-title">
  <div class="modal-card">
    <div class="row between">
      <h2 id="track-modal-title">Edit track</h2>
      ${tool('track-modal-close', 'Close', 'close')}
    </div>
    <form id="track-form" class="modal-form">
      <label class="field">
        <span class="small muted">Title</span>
        <input id="tr-title" class="input" type="text" maxlength="240" required />
      </label>
      <div class="field-grid">
        <label class="field">
          <span class="small muted">Artist</span>
          <input id="tr-artist" class="input" type="text" maxlength="240" />
        </label>
        <label class="field">
          <span class="small muted">Album</span>
          <input id="tr-album" class="input" type="text" maxlength="240" />
        </label>
      </div>
      <div class="field-grid">
        <label class="field">
          <span class="small muted">Genre</span>
          <input id="tr-genre" class="input" type="text" maxlength="100" />
        </label>
        <label class="field">
          <span class="small muted">Year</span>
          <input id="tr-year" class="input" type="number" min="1850" max="2200" step="1" />
        </label>
      </div>
      <div class="field-grid">
        <label class="field">
          <span class="small muted">BPM</span>
          <input id="tr-bpm" class="input" type="number" min="1" max="400" step="0.1" />
        </label>
        <label class="field">
          <span class="small muted">Energy (0–1)</span>
          <input id="tr-energy" class="input" type="number" min="0" max="1" step="0.01" />
        </label>
      </div>
      <label class="field">
        <span class="small muted">Moods (comma-separated)</span>
        <input id="tr-moods" class="input" type="text" placeholder="chill, synth, focus" />
      </label>
      <div id="track-form-msg" role="alert" class="inline-msg err" hidden></div>
      <div class="row between form-actions">
        ${tool('track-delete-btn', 'Delete track', 'trash', 'err')}
        <div class="row">
          <button id="track-modal-cancel" class="btn" type="button">Cancel</button>
          <button id="track-modal-save" class="btn primary" type="submit">Save changes</button>
        </div>
      </div>
    </form>
  </div>
</dialog>

<!-- Sync Conflict Resolution Modal -->
<dialog id="conflicts-modal" aria-labelledby="conflicts-modal-title">
  <div class="modal-card">
    <div class="row between">
      <h2 id="conflicts-modal-title">Resolve sync conflicts</h2>
      ${tool('conflicts-modal-close', 'Close', 'close')}
    </div>
    <div id="conflicts-list" class="modal-list"></div>
  </div>
</dialog>
<dialog id="confirm-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-text">
  <form method="dialog" class="modal-card">
    <h2 id="confirm-title"></h2>
    <p id="confirm-text" class="muted"></p>
    <div class="row between">
      <button class="btn" value="cancel" autofocus>Cancel</button>
      <button class="btn danger" id="confirm-accept" value="yes"></button>
    </div>
  </form>
</dialog>
<dialog id="actions-dialog" aria-labelledby="actions-title">
  <div class="modal-card">
    <div class="row between"><h2 id="actions-title"></h2>${tool('actions-close', 'Close', 'close')}</div>
    <div id="actions-list"></div>
  </div>
</dialog>`;

export function bindDialogs() {
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => {
      const toast = $('toast');
      if (dialog.contains(toast)) (document.querySelector('dialog[open]') || document.body).append(toast);
    });
    dialog.addEventListener('click', event => {
      if (event.target === dialog) dialog.close();
    });
  }
  $('actions-close').onclick = () => $('actions-dialog').close();
}

export function confirmAction(label, message) {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = label + '?';
  $('confirm-text').textContent = message;
  $('confirm-accept').textContent = label;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true });
  });
}

export function showActions(title, items) {
  const dialog = $('actions-dialog');
  $('actions-title').textContent = title;
  $('actions-list').replaceChildren(...items.map(([label, glyph, callback, disabled]) => {
    const btn = action(label, () => {
      dialog.close();
      callback();
    }, 'modal-list-item', glyph);
    btn.disabled = !!disabled;
    return btn;
  }));
  dialog.showModal();
}

export function renderConflicts(conflicts, resolve) {
  const list = $('conflicts-list');
  if (!conflicts.length) {
    list.replaceChildren(node('p', 'muted', 'All conflicts resolved.'));
    return;
  }
  list.replaceChildren(...conflicts.map(c => {
    const card = node('section', 'conflict-card');
    const title = c.serverSnapshot?.title || c.serverSnapshot?.name || c.entityId;
    card.append(node('h3', '', title));
    for (const field of c.conflictedFields?.length ? c.conflictedFields : Object.keys(c.localPatch || {})) {
      const key = field === 'albumArtist' ? 'album_artist' : field === 'moods' ? 'mood_json' : field;
      let server = c.serverSnapshot?.[key];
      if (field === 'moods' && typeof server === 'string') {
        try { server = JSON.parse(server); } catch { /* Show the original value. */ }
      }
      const diff = node('div', 'field-grid');
      for (const [source, value] of [['Your edit', c.localPatch?.[field]], ['Server', server]]) {
        const side = node('div', 'conflict-side');
        const text = Array.isArray(value) ? value.join(', ') : value;
        side.append(node('div', 'small muted', source + ' · ' + field), String(text ?? '') || '(empty)');
        diff.append(side);
      }
      card.append(diff);
    }
    const actions = node('div', 'row');
    actions.append(action('Keep mine', () => resolve(c.id, 'keep_mine'), 'btn primary'),
      action('Use server', () => resolve(c.id, 'use_server')));
    card.append(actions);
    return card;
  }));
}

export function showPlaylistEditor(playlist) {
  $('playlist-modal-title').textContent = playlist ? 'Edit playlist' : 'New playlist';
  $('pl-name').value = playlist ? playlist.name || '' : '';
  $('pl-desc').value = playlist ? playlist.description || '' : '';
  $('playlist-form-msg').hidden = true;
  $('playlist-modal').showModal();
  $('pl-name').focus();
}

export function showTrackEditor(track, moods) {
  $('tr-title').value = track.title || '';
  $('tr-artist').value = track.artist || '';
  $('tr-album').value = track.album || '';
  $('tr-genre').value = track.genre || '';
  $('tr-year').value = track.year ?? '';
  $('tr-bpm').value = track.bpm ?? '';
  $('tr-energy').value = track.energy ?? '';
  $('tr-moods').value = moods.join(', ');
  $('track-form-msg').hidden = true;
  $('track-modal').showModal();
  $('tr-title').focus();
}
