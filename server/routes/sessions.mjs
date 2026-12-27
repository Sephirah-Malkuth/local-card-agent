import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import {
  archiveSessionMessages,
  createSession,
  deleteSession,
  getSession,
  listAllRecentSessions,
  listSessions,
  persistSessionStep,
  readSessionMedia,
  updateSessionMeta,
} from '../session-store.mjs';

function parseBoolQuery(val) {
  const s = String(val ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

export function registerSessionRoutes(router) {
  router.get('/sessions', async (req, res, next) => {
    try {
      const scope = String(req.query?.scope || '').trim().toLowerCase();
      const includeArchived = parseBoolQuery(req.query?.includeArchived);
      if (scope === 'all') {
        const limit = Number(req.query?.limit) || 50;
        const sessions = await listAllRecentSessions(req.lcaUser, { includeArchived, limit });
        res.json({ ok: true, scope: 'all', includeArchived, sessions });
        return;
      }
      const workspaceId = req.query?.workspaceId || DEFAULT_WORKSPACE_ID;
      const sessions = await listSessions(req.lcaUser, workspaceId, { includeArchived });
      res.json({ ok: true, workspaceId, includeArchived, sessions });
    } catch (error) {
      next(error);
    }
  });

  router.post('/sessions', async (req, res, next) => {
    try {
      const workspaceId = req.body?.workspaceId || DEFAULT_WORKSPACE_ID;
      const session = await createSession(req.lcaUser, workspaceId, {
        title: req.body?.title,
      });
      res.status(201).json({ ok: true, session });
    } catch (error) {
      next(error);
    }
  });

  router.get('/sessions/:sessionId', async (req, res, next) => {
    try {
      const workspaceId = req.query?.workspaceId || DEFAULT_WORKSPACE_ID;
      const session = await getSession(req.lcaUser, workspaceId, req.params.sessionId);
      res.json({ ok: true, session });
    } catch (error) {
      next(error);
    }
  });

  const handleMetaUpdate = async (req, res, next) => {
    try {
      const workspaceId = req.body?.workspaceId || req.query?.workspaceId || DEFAULT_WORKSPACE_ID;
      const session = await updateSessionMeta(
        req.lcaUser,
        workspaceId,
        req.params.sessionId,
        req.body || {},
      );
      res.json({ ok: true, session });
    } catch (error) {
      next(error);
    }
  };

  if (typeof router.patch === 'function') {
    router.patch('/sessions/:sessionId', handleMetaUpdate);
  }
  router.post('/sessions/:sessionId/meta', handleMetaUpdate);

  router.post('/sessions/:sessionId/step', async (req, res, next) => {
    try {
      const workspaceId = req.body?.workspaceId || req.query?.workspaceId || DEFAULT_WORKSPACE_ID;
      const session = await persistSessionStep(
        req.lcaUser,
        workspaceId,
        req.params.sessionId,
        req.body || {},
      );
      res.json({ ok: true, session });
    } catch (error) {
      next(error);
    }
  });

  router.post('/sessions/:sessionId/archive', async (req, res, next) => {
    try {
      const workspaceId = req.body?.workspaceId || req.query?.workspaceId || DEFAULT_WORKSPACE_ID;
      const result = await archiveSessionMessages(
        req.lcaUser,
        workspaceId,
        req.params.sessionId,
        req.body || {},
      );
      res.json({ ok: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  router.get('/sessions/:sessionId/media/:mediaId', async (req, res, next) => {
    try {
      const workspaceId = req.query?.workspaceId || DEFAULT_WORKSPACE_ID;
      // Validate session exists inside user's workspace before reading media
      await getSession(req.lcaUser, workspaceId, req.params.sessionId);
      const media = await readSessionMedia(req.lcaUser, workspaceId, req.params.mediaId);
      res.json({ ok: true, ...media });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/sessions/:sessionId', async (req, res, next) => {
    try {
      const workspaceId = req.query?.workspaceId || DEFAULT_WORKSPACE_ID;
      const result = await deleteSession(req.lcaUser, workspaceId, req.params.sessionId);
      res.json({ ok: true, ...result });
    } catch (error) {
      next(error);
    }
  });
}
