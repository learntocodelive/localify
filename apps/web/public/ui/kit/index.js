import { SYNC_STATES } from '../../vendor/sync/index.js';
import { $, icon, tool } from './controls.js';
import { dialogs, bindDialogs } from './dialogs.js';
import { library } from './library.js';
import { settingsViews } from './settings.js';
import { playerViews } from './player.js';

const brand = '<div class="brand"><img src="/icon.svg" alt="">Localify</div>';
const login = `
  <section id="login-view" role="main" hidden>
    ${brand}
    <div class="welcome">
      <div class="record" aria-hidden="true"><div class="vinyl"></div><div class="sleeve"></div></div>
      <div class="sign-in">
        <h1>Welcome back</h1>
        <p class="muted">Sign in to listen to your music on this device.</p>
        <form id="login-form">
          <label for="recovery-key">Owner recovery key</label>
          <div class="input-wrap">
            <input id="recovery-key" type="password" autocomplete="off" placeholder="Enter your key" required>
            ${tool('reveal-key', 'Show key', 'eye')}
          </div>
          <div id="login-msg" role="alert" class="inline-msg" hidden></div>
          <button id="login-submit" class="btn primary" type="submit">Sign in ${icon('arrow')}</button>
        </form>
        <details class="muted small"><summary>Where do I find my key?</summary>
          <p>Use the owner recovery key saved during setup in <code>.localify/secrets.env</code> on your host computer. Keep it private.</p>
        </details>
      </div>
    </div>
    <div id="login-health" class="small muted" role="status">Connecting…</div>
  </section>`;

const navigation = `
  <aside>
    ${brand}
    <nav aria-label="Main">
      ${[['library', 'Library', 'library'], ['offline', 'Downloads', 'download'], ['account', 'Account', 'account']]
        .map(([id, name, glyph]) => `<button type="button" class="nav-tab" data-tab="${id}" aria-controls="tab-${id}"
          aria-current="${id === 'library' ? 'page' : 'false'}">${icon(glyph)}${name}</button>`).join('')}
    </nav>
    <div class="playlists">
      <div class="row between"><h2 class="eyebrow">Playlists</h2>${tool('new-playlist-btn', 'New playlist', 'plus')}</div>
      <div id="playlist-row" aria-label="Playlists" role="group"></div>
    </div>
  </aside>`;

export function mount() {
  $('root').innerHTML = `${login}
    <div id="app-view" hidden>
      ${navigation}
      <main>
        <header>
          ${brand}
          <label class="input-wrap search">${icon('search')}
            <input id="search-input" type="search" placeholder="Search songs, artists, albums…" aria-label="Search library" aria-keyshortcuts="/">
            <kbd>/</kbd>
          </label>
          <span id="offline-pill" class="pill warn" hidden>Offline only</span>
          <button id="sync-pill" title="Sync library" type="button">${icon('sync')}<span id="sync-label" role="status">Sync</span></button>
        </header>
        <div id="conflicts-banner" class="banner" hidden>
          <strong id="conflicts-banner-text"></strong>
          <button id="open-conflicts-btn" class="btn" type="button">Review edits</button>
        </div>
        <div id="queue-banner" class="banner queue-banner" hidden>
          <div class="queue-banner-row">
            <span id="queue-banner-text" class="tabular" role="status"></span>
            <button id="cancel-downloads-btn" class="btn" type="button">Cancel downloads</button>
          </div>
          <div class="meter" aria-hidden="true"><span id="queue-banner-fill"></span></div>
        </div>
        ${library}${settingsViews}
      </main>
      ${playerViews}
    </div>
    ${dialogs}
    <div id="toast" role="status" hidden></div>
    <audio id="audio-el" preload="metadata" playsinline></audio>`;
  if (navigator.standalone) {
    // iOS can exclude the status bar from 100dvh even with viewport-fit=cover.
    const syncScreenHeight = () => {
      const fullWidth = window.innerWidth === screen.width;
      $('app-view').style.setProperty('--standalone-height', fullWidth ? `${screen.height}px` : '');
    };
    syncScreenHeight();
    window.addEventListener('resize', syncScreenHeight);
  }
  bindDialogs();
  const reveal = $('reveal-key');
  reveal.onclick = () => {
    const key = $('recovery-key');
    const visible = key.type === 'password';
    key.type = visible ? 'text' : 'password';
    reveal.ariaLabel = reveal.title = visible ? 'Hide key' : 'Show key';
    reveal.ariaPressed = String(visible);
  };
}

export function showView(signedIn) {
  $('root').ariaBusy = 'false';
  if (!signedIn) {
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
    $('recovery-key').type = 'password';
    $('reveal-key').ariaPressed = 'false';
    $('reveal-key').ariaLabel = $('reveal-key').title = 'Show key';
  }
  $('app-view').hidden = !signedIn;
  $('login-view').hidden = signedIn;
}

export function selectTab(name) {
  $('toast').hidden = true;
  for (const btn of document.querySelectorAll('.nav-tab')) {
    const selected = btn.dataset.tab === name;
    btn.setAttribute('aria-current', selected ? 'page' : 'false');
    $('tab-' + btn.dataset.tab).hidden = !selected;
  }
  $('app-view').scrollTop = 0;
  window.scrollTo(0, 0);
}

export function renderSyncStatus(snap) {
  const pill = $('sync-label');
  if (snap.conflictCount > 0) {
    pill.textContent = `${snap.conflictCount} conflict${snap.conflictCount === 1 ? '' : 's'}`;
    pill.className = 'pill warn';
  } else if (snap.state === SYNC_STATES.SYNCING) {
    pill.textContent = 'Syncing…';
    pill.className = 'pill accent';
  } else if (!snap.online || snap.state === SYNC_STATES.OFFLINE) {
    pill.textContent = snap.outboxCount > 0 ? `Offline · ${snap.outboxCount} pending` : 'Offline';
    pill.className = 'pill warn';
  } else if (snap.outboxCount > 0) {
    pill.textContent = `${snap.outboxCount} pending`;
    pill.className = 'pill warn';
  } else if (snap.state === SYNC_STATES.ERROR) {
    pill.textContent = 'Sync error';
    pill.className = 'pill err';
  } else {
    pill.textContent = 'Synced';
    pill.className = 'pill ok';
  }

  const action = snap.conflictCount > 0 ? 'Review sync conflicts' : 'Sync library';
  $('sync-pill').title = action;
  $('sync-pill').ariaLabel = pill.textContent + ' · ' + action;
  const banner = $('conflicts-banner');
  if (banner) {
    if (snap.conflictCount > 0) {
      $('conflicts-banner-text').textContent = `${snap.conflictCount} sync conflict${snap.conflictCount === 1 ? '' : 's'} to review`;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }
}

export function bindNavigation(select) {
  for (const tab of document.querySelectorAll('.nav-tab')) {
    tab.onclick = () => select(tab.dataset.tab);
  }
}
