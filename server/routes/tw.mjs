import {
  applyStagedTwUpdate,
  getTwStatus,
  pullOrDirectUpdateTw,
  rollbackTwFromBackup,
  runTwSelfCheck,
  stageTwSmartUpdate,
} from '../tw-updater.mjs';

export function registerTwRoutes(router) {
  router.get('/tw/status', async (req, res, next) => {
    try {
      const status = await getTwStatus(req.lcaUser);
      res.json({ ok: true, ...status });
    } catch (error) {
      next(error);
    }
  });

  const handleDirectPull = async (req, res, next) => {
    try {
      const result = await pullOrDirectUpdateTw(req.lcaUser);
      res.json(result);
    } catch (error) {
      next(error);
    }
  };

  router.post('/tw/pull', handleDirectPull);
  router.post('/tw/update/direct', handleDirectPull);

  router.post('/tw/update/smart-stage', async (req, res, next) => {
    try {
      const result = await stageTwSmartUpdate(req.lcaUser);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/tw/update/smart-apply', async (req, res, next) => {
    try {
      const result = await applyStagedTwUpdate(req.lcaUser);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/tw/update/rollback', async (req, res, next) => {
    try {
      const result = await rollbackTwFromBackup(req.lcaUser);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/tw/check', async (req, res, next) => {
    try {
      const result = await runTwSelfCheck(req.lcaUser.twWorkspaceDir);
      res.json({ ok: result.ok, selfCheck: result });
    } catch (error) {
      next(error);
    }
  });
}
