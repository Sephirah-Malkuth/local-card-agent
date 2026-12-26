import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import {
  createSession,
  deleteSession,
  getSession,
  listSessions,
  persistSessionStep,
} from '../session-store.mjs';

export function registerSessionRoutes(router) {
  router.get('/sessions', async (req, res, next) => {
    try {
      const workspaceId = req.query?.workspaceId || DEFAULT_WORKSPACE_ID;
      const sessions = await listSessions(req.lcaUser, workspaceId);
      res.json({ ok: true, workspaceId, sessions });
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
