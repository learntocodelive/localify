/**
 * Localify Cloudflare Worker entry router (Single Origin: API + Static Assets + D1 + R2/B2).
 */
import {
  API_PREFIX,
  ERROR_CODES,
  SCOPES,
  jsonError,
  jsonOk,
} from '../../../packages/contracts/index.js';
import { readJsonBody, withSecurityHeaders } from './common/http.js';
import { authenticate, requireScope, requireSessionAndCsrf } from './domains/auth.js';
import { serveStaticAsset } from './platform/sw-headers.js';
import {
  handleGetSession,
  handleHealth,
  handleListDevices,
  handleLogin,
  handleLogout,
  handleRevokeDevice,
  handleUsage,
} from './features/auth/handlers.js';
import {
  handleGetArtwork,
  handleGetMedia,
  handleLibrary,
  handleSync,
} from './features/library/handlers.js';
import {
  handleAbortUpload,
  handleCommitUpload,
  handleCreatePlaylist,
  handleCreateUpload,
  handleDeleteTrack,
  handleGetTrack,
  handleListPlaylists,
  handlePatchTrack,
  handleUpdateTrackArtwork,
  handleUploadArtwork,
  handleUploadAudio,
  runGarbageCollection,
} from './features/ingestion/handlers.js';
import {
  handleAddPlaylistItem,
  handleBatchMutations,
  handleDeletePlaylist,
  handleDeletePlaylistItem,
  handleGetPlaylist,
  handlePatchPlaylist,
  handlePatchPlaylistItem,
} from './features/sync/handlers.js';
import {
  handleApprovePairing,
  handleCreatePairing,
  handleExchangePairing,
  handleLookupPairing,
} from './features/pairing/handlers.js';
import { handleExport, handleRestore } from './features/export/handlers.js';

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  try {
    if (pathname.startsWith(API_PREFIX)) {
      const sub = pathname.slice(API_PREFIX.length);

      // ── Health & Auth ────────────────────────────────────────────────────
      if (sub === '/health' && method === 'GET') return await handleHealth(env);
      if (sub === '/auth/login' && method === 'POST') return await handleLogin(request, env);
      if (sub === '/auth/session' && method === 'GET') return await handleGetSession(request, env);
      if (sub === '/auth/logout' && method === 'POST') return await handleLogout(request, env);

      if (sub === '/devices' && method === 'GET') return await handleListDevices(request, env);
      const devMatch = sub.match(/^\/devices\/([^/]+)$/);
      if (devMatch && method === 'DELETE') return await handleRevokeDevice(request, env, devMatch[1]);

      // ── Agent Device Pairing ─────────────────────────────────────────────
      if (sub === '/pairings' && method === 'POST') {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleCreatePairing(request, env, parsed.data);
      }

      if (sub === '/pairings/lookup' && method === 'GET') {
        const actor = await authenticate(request, env);
        const denied = requireScope(actor, SCOPES.ADMIN);
        if (denied) return denied;
        if (actor.kind !== 'session') {
          return jsonError(ERROR_CODES.FORBIDDEN, 'Owner browser session required.', 403);
        }
        return await handleLookupPairing(env, url);
      }

      const pairApproveMatch = sub.match(/^\/pairings\/([^/]+)\/approve$/);
      if (pairApproveMatch && method === 'POST') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.ADMIN);
        if (error) return error;
        if (actor.kind !== 'session') {
          return jsonError(ERROR_CODES.FORBIDDEN, 'Owner browser session required.', 403);
        }
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleApprovePairing(env, pairApproveMatch[1], parsed.data);
      }

      const pairExchangeMatch = sub.match(/^\/pairings\/([^/]+)\/exchange$/);
      if (pairExchangeMatch && method === 'POST') {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleExchangePairing(env, pairExchangeMatch[1], parsed.data);
      }

      // ── Library, Sync & Media Streaming ──────────────────────────────────
      if (sub === '/usage' && method === 'GET') return await handleUsage(request, env);
      if (sub === '/library' && method === 'GET') return await handleLibrary(request, env, url);
      if (sub === '/sync' && method === 'GET') return await handleSync(request, env, url);

      const mediaMatch = sub.match(/^\/media\/([^/]+)$/);
      if (mediaMatch && (method === 'GET' || method === 'HEAD')) {
        return await handleGetMedia(request, env, mediaMatch[1]);
      }

      const artMatch = sub.match(/^\/artwork\/([^/]+)$/);
      if (artMatch && (method === 'GET' || method === 'HEAD')) {
        return await handleGetArtwork(request, env, artMatch[1]);
      }

      // ── Ingestion & Upload Lifecycle ─────────────────────────────────────
      if (sub === '/uploads' && method === 'POST') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleCreateUpload(request, env, actor, parsed.data);
      }

      const upAudioMatch = sub.match(/^\/uploads\/([^/]+)\/audio$/);
      if (upAudioMatch && method === 'PUT') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        return await handleUploadAudio(request, env, actor, upAudioMatch[1]);
      }

      const upArtMatch = sub.match(/^\/uploads\/([^/]+)\/artwork$/);
      if (upArtMatch && method === 'PUT') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        return await handleUploadArtwork(request, env, actor, upArtMatch[1]);
      }

      const upCommitMatch = sub.match(/^\/uploads\/([^/]+)\/commit$/);
      if (upCommitMatch && method === 'POST') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleCommitUpload(request, env, actor, upCommitMatch[1], parsed.data);
      }

      const upDelMatch = sub.match(/^\/uploads\/([^/]+)$/);
      if (upDelMatch && method === 'DELETE') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        return await handleAbortUpload(env, actor, upDelMatch[1]);
      }

      // ── Tracks ───────────────────────────────────────────────────────────
      const trackArtMatch = sub.match(/^\/tracks\/([^/]+)\/artwork$/);
      if (trackArtMatch && method === 'PUT') {
        const { error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_WRITE);
        if (error) return error;
        return await handleUpdateTrackArtwork(request, env, trackArtMatch[1]);
      }

      const trackMatch = sub.match(/^\/tracks\/([^/]+)$/);
      if (trackMatch) {
        if (method === 'GET') {
          const actor = await authenticate(request, env);
          const denied = requireScope(actor, SCOPES.LIBRARY_READ);
          if (denied) return denied;
          return await handleGetTrack(env, trackMatch[1]);
        }
        if (method === 'PATCH') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_WRITE);
          if (error) return error;
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return parsed.response;
          return await handlePatchTrack(env, trackMatch[1], parsed.data);
        }
        if (method === 'DELETE') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_DELETE);
          if (error) return error;
          return await handleDeleteTrack(env, trackMatch[1]);
        }
      }

      // ── Playlists & Sync Mutations ───────────────────────────────────────
      if (sub === '/playlists') {
        if (method === 'GET') {
          const actor = await authenticate(request, env);
          const denied = requireScope(actor, SCOPES.LIBRARY_READ);
          if (denied) return denied;
          return await handleListPlaylists(env);
        }
        if (method === 'POST') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
          if (error) return error;
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return parsed.response;
          return await handleCreatePlaylist(env, parsed.data);
        }
      }

      const plItemMatch = sub.match(/^\/playlists\/([^/]+)\/items\/([^/]+)$/);
      if (plItemMatch) {
        if (method === 'PATCH') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
          if (error) return error;
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return parsed.response;
          return await handlePatchPlaylistItem(env, plItemMatch[1], plItemMatch[2], parsed.data);
        }
        if (method === 'DELETE') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
          if (error) return error;
          return await handleDeletePlaylistItem(env, plItemMatch[1], plItemMatch[2]);
        }
      }

      const plItemsMatch = sub.match(/^\/playlists\/([^/]+)\/items$/);
      if (plItemsMatch && method === 'POST') {
        const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleAddPlaylistItem(env, plItemsMatch[1], parsed.data);
      }

      const plMatch = sub.match(/^\/playlists\/([^/]+)$/);
      if (plMatch) {
        if (method === 'GET') {
          const actor = await authenticate(request, env);
          const denied = requireScope(actor, SCOPES.LIBRARY_READ);
          if (denied) return denied;
          return await handleGetPlaylist(env, plMatch[1]);
        }
        if (method === 'PATCH') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
          if (error) return error;
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return parsed.response;
          return await handlePatchPlaylist(env, plMatch[1], parsed.data);
        }
        if (method === 'DELETE') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_DELETE);
          if (error) return error;
          return await handleDeletePlaylist(env, plMatch[1]);
        }
      }

      if (sub === '/mutations' && method === 'POST') {
        const { actor, error } = await requireSessionAndCsrf(request, env);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleBatchMutations(env, actor, parsed.data);
      }

      // ── Export, Restore & Housekeeping ───────────────────────────────────
      if (sub === '/export' && method === 'GET') {
        const actor = await authenticate(request, env);
        const denied = requireScope(actor, SCOPES.ADMIN);
        if (denied) return denied;
        return await handleExport(env);
      }

      if (sub === '/admin/restore' && method === 'POST') {
        const { error } = await requireSessionAndCsrf(request, env, SCOPES.ADMIN);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleRestore(env, parsed.data);
      }

      if (sub === '/admin/gc' && method === 'POST') {
        const { error } = await requireSessionAndCsrf(request, env, SCOPES.ADMIN);
        if (error) return error;
        const result = await runGarbageCollection(env);
        return jsonOk(result, result.ok ? 200 : 503);
      }

      return jsonError(ERROR_CODES.NOT_FOUND, `Unknown API route: ${method} ${pathname}`, 404);
    }

    if (env.ASSETS) {
      return await serveStaticAsset(request, env, pathname);
    }
    return jsonError(ERROR_CODES.NOT_FOUND, 'Not found.', 404);
  } catch (err) {
    return jsonError(ERROR_CODES.INTERNAL_ERROR, err?.message || 'Internal server error.', 500);
  }
}

export default {
  async fetch(request, env) {
    const res = await handleRequest(request, env);
    return withSecurityHeaders(res);
  },
};
