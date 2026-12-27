import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import {
  applyCardToSt,
  checkCardWorkspace,
  createBlankCardWorkspace,
  exportCardWorkspace,
  formatExportContentDisposition,
  getCardWorkspaceDetails,
  getSingleFileDiff,
  getWorkspaceDiffSummary,
  importCardFromSt,
  listCardQuickTargets,
  listStCharacters,
  readStWorldbookSummary,
  restoreCardCheckpoint,
  revertSingleFileToBaseline,
  simulateWorkspaceWorldbook,
  uploadCardWorkspaceAsset,
} from '../card-library.mjs';
import { createCheckpoint, listCheckpoints } from '../checkpoints.mjs';
import { validateWorkspaceId, withCardLock } from '../user-workspace.mjs';

export function registerCardRoutes(router) {
  router.get('/cards/st-characters', async (req, res, next) => {
    try {
      const characters = await listStCharacters(req.lcaUser);
      res.json({ ok: true, characters });
    } catch (error) {
      next(error);
    }
  });

  router.get('/cards/st-worldbook', async (req, res, next) => {
    try {
      const name = String(req.query?.name || '').trim();
      const summary = await readStWorldbookSummary(req.lcaUser, name);
      res.json({ ok: true, ...summary });
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/import-from-st', async (req, res, next) => {
    try {
      const result = await importCardFromSt(req.lcaUser, {
        avatar: req.body?.avatar,
        workspaceId: req.body?.workspaceId || '',
      });
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/create-blank', async (req, res, next) => {
    try {
      const result = await createBlankCardWorkspace(req.lcaUser, {
        workspaceId: req.body?.workspaceId || '',
        name: req.body?.name,
        creator: req.body?.creator,
        description: req.body?.description,
        firstMes: req.body?.firstMes,
        worldName: req.body?.worldName,
      });
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/cards/:workspaceId', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const details = await getCardWorkspaceDetails(req.lcaUser, ws);
      res.json({ ok: true, ...details });
    } catch (error) {
      next(error);
    }
  });

  router.get('/cards/:workspaceId/diff', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const summary = await getWorkspaceDiffSummary(req.lcaUser, ws);
      res.json({ ok: true, ...summary });
    } catch (error) {
      next(error);
    }
  });

  router.get('/cards/:workspaceId/diff/file', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const filePath = String(req.query?.path || '').trim();
      const diff = await getSingleFileDiff(req.lcaUser, ws, filePath);
      res.json({ ok: true, ...diff });
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/:workspaceId/diff/revert-file', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const filePath = String(req.body?.path || '').trim();
      const result = await revertSingleFileToBaseline(req.lcaUser, ws, filePath);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/:workspaceId/check', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const result = await checkCardWorkspace(req.lcaUser, ws);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/:workspaceId/simulate-worldbook', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const sampleText = String(req.body?.sampleText ?? '');
      const result = await simulateWorkspaceWorldbook(req.lcaUser, ws, sampleText);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/cards/:workspaceId/quick-targets', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const result = await listCardQuickTargets(req.lcaUser, ws);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  const sendExportResponse = (res, exported) => {
    res.status(200);
    res.setHeader('Content-Type', exported.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-LCA-Export-Format', exported.format);
    if (exported.format === 'png' || exported.format === 'json') {
      res.setHeader('X-LCA-Lint-Warnings', String(exported.warningCount || 0));
    }
    if (Number.isFinite(exported.fileCount)) {
      res.setHeader('X-LCA-File-Count', String(exported.fileCount));
    }
    res.setHeader(
      'Content-Disposition',
      formatExportContentDisposition(exported.asciiFallback, exported.filename),
    );
    if (typeof res.send === 'function') {
      res.send(exported.buffer);
    } else {
      res.end(exported.buffer);
    }
  };

  router.get('/cards/:workspaceId/export', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const format = String(req.query?.format || '').trim().toLowerCase();
      const exported = await exportCardWorkspace(req.lcaUser, ws, { format });
      sendExportResponse(res, exported);
    } catch (error) {
      next(error);
    }
  });

  // Legacy route kept for backward compatibility (delegates to unified format=zip exporter)
  router.get('/cards/:workspaceId/export-zip', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const includePng = req.query?.includePng === '1' || req.query?.includePng === 'true';
      const exported = await exportCardWorkspace(req.lcaUser, ws, {
        format: 'zip',
        includePng,
      });
      sendExportResponse(res, exported);
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/:workspaceId/apply', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const result = await applyCardToSt(req.lcaUser, ws, {
        resolution: req.body?.resolution || '',
        newCardName: req.body?.newCardName || '',
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/:workspaceId/upload', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const result = await uploadCardWorkspaceAsset(req.lcaUser, ws, {
        mode: req.body?.mode || 'asset',
        filename: req.body?.filename || '',
        targetDir: req.body?.targetDir || '',
        targetPath: req.body?.targetPath || '',
        mimeType: req.body?.mimeType || '',
        dataBase64: req.body?.dataBase64 || '',
        dataUrl: req.body?.dataUrl || '',
      });
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/cards/:workspaceId/checkpoints', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const data = await listCheckpoints(req.lcaUser, ws);
      res.json({ ok: true, ...data });
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/:workspaceId/checkpoints', async (req, res, next) => {
    try {
      const ws = validateWorkspaceId(req.params.workspaceId || DEFAULT_WORKSPACE_ID);
      const result = await withCardLock(`${req.lcaUser.handle}:${ws}`, () => createCheckpoint(req.lcaUser, ws, {
        reason: 'manual',
        label: req.body?.label || '手动检查点',
      }));
      res.status(201).json({ ok: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  router.post('/cards/:workspaceId/checkpoints/:checkpointId/restore', async (req, res, next) => {
    try {
      const ws = req.params.workspaceId || DEFAULT_WORKSPACE_ID;
      const result = await restoreCardCheckpoint(req.lcaUser, ws, req.params.checkpointId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });
}
