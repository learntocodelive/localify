export const $ = id => document.getElementById(id);
const paths = {
  copy: 'M8 8h12v13H8zM4 16V3h12',
  library: 'M4 4v16M9 4v16m5-15 5 15',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  upload: 'M12 15V3m-5 5 5-5 5 5M4 15v5h16v-5',
  saved: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
  account: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 6 0 0 1 16 0',
  plus: 'M5 12h14M12 5v14', close: 'M6 6l12 12M18 6 6 18',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  sync: 'M20 10A8 8 0 0 0 6 7L4 9m0-5v5h5m-5 5a8 8 0 0 0 14 3l2-2m0 5v-5h-5',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  play: 'M6 4.5v15a1 1 0 0 0 1.5.86l13-7.5a1 1 0 0 0 0-1.72l-13-7.5A1 1 0 0 0 6 4.5',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  next: 'M4 5v14l12-7zM18 5h1v14h-1z', prev: 'M20 5v14L8 12zM6 5H5v14h1z',
  shuffle: 'M3 6h2c6 0 7 12 13 12h3m-3-3 3 3-3 3M3 18h2q3 0 5-4m4-5q2-3 4-3h3m-3-3 3 3-3 3',
  repeat: 'M3 11V9q0-4 4-4h13m-3-3 3 3-3 3m4 5v2q0 4-4 4H4m3-3-3 3 3 3',
  volume: 'M3 9h4l5-4v14l-5-4H3zM16 9q3 3 0 6m3-9q5 6 0 12',
  muted: 'M3 9h4l5-4v14l-5-4H3zM16 10l5 5m0-5-5 5',
  queue: 'M3 6h17M3 12h10M3 18h8m5-5v7l5-3.5z',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  edit: 'M4 16 16 4q2-2 4 0t0 4L8 20l-5 1zM14 6l4 4',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  up: 'M12 20V4m-7 7 7-7 7 7', down: 'M12 4v16m-7-7 7 7 7-7',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  eye: 'M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  note: 'M9 17V5l11-2v12M9 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0M20 15a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
};

// Only static kit strings go into templates. Bind library and server data via textContent.
export function icon(name) {
  const solid = ['play', 'pause', 'prev', 'next'].includes(name);
  return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="${solid ? 'currentColor' : 'none'}"
    stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="${name === 'more' ? 3.8 : solid ? 1 : 1.8}"><path d="${paths[name]}"/></svg>`;
}

export function button(id, label, glyph, style = '') {
  return `<button type="button" id="${id}" class="btn ${style}">${glyph ? icon(glyph) : ''}${label}</button>`;
}

export function tool(id, label, glyph, style = '') {
  return `<button type="button" id="${id}" class="tool ${style}" title="${label}" aria-label="${label}">${icon(glyph)}</button>`;
}

export function setTool(el, label, glyph) {
  if (el.dataset.glyph !== glyph) {
    el.innerHTML = icon(glyph);
    el.dataset.glyph = glyph;
  }
  el.ariaLabel = el.title = label;
}

export function toggle(id, label, description) {
  return `<label class="setting-row"><span><strong>${label}</strong><span class="muted small">${description}</span></span>
    <input class="switch" id="${id}" aria-label="${label}" type="checkbox" role="switch"></label>`;
}

export function node(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

export function action(label, callback, style = 'btn', glyph) {
  const el = node('button', style);
  el.type = 'button';
  if (glyph) el.innerHTML = icon(glyph);
  el.append(label);
  el.addEventListener('click', callback);
  return el;
}

export function status(id, message, kind = '') {
  const el = $(id);
  el.hidden = !message;
  el.textContent = message || '';
  el.className = 'inline-msg ' + kind;
}

let toastTimer;
export function showToast(message, ms = 2800) {
  const el = $('toast');
  const dialogs = document.querySelectorAll('dialog[open]');
  const region = $('tab-library').hidden ? document.body : $('library-results');
  (dialogs[dialogs.length - 1] || region).append(el);
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

export function fmtTime(sec) {
  const total = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}

export function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function trackCount(n) {
  return n + (n === 1 ? ' track' : ' tracks');
}

export function artworkUrl(track) {
  const id = track?.artwork_id || track?.artworkId;
  return typeof id === 'string' && /^[a-zA-Z0-9._-]+$/.test(id)
    ? '/api/v1/artwork/' + encodeURIComponent(id) : '/ui/kit/coast.svg';
}

export function setArt(img, track) {
  const url = artworkUrl(track);
  if (img.dataset.source !== url) {
    img.dataset.source = url;
    img.onerror = () => {
      img.onerror = null;
      img.src = artworkUrl();
    };
    img.src = url;
  }
  const seed = String(track?.album || track?.title || '').split('').reduce((n, c) => n + c.charCodeAt(0), 0);
  img.dataset.tint = track && url === artworkUrl() ? seed % 6 : 0;
}
