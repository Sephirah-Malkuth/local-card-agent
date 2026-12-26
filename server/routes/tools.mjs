import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import { executeSandboxTool } from '../sandbox-tools.mjs';
import { executeWebSearchProxy } from '../web-search.mjs';

export function registerToolRoutes(router) {
  router.post('/tools/execute', async (req, res, next) => {
    const startedAt = Date.now();
    try {
      const workspaceId = req.body?.workspaceId || DEFAULT_WORKSPACE_ID;
      const toolName = String(req.body?.name || '').trim();
      const args = req.body?.args && typeof req.body.args === 'object' ? req.body.args : {};

      if (!toolName) {
        res.status(400).json({ ok: false, error: '缺少工具名 name' });
        return;
      }

      const output = await executeSandboxTool(req.lcaUser, workspaceId, toolName, args);
      res.json({
        ok: true,
        name: toolName,
        output,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/tools/web-search', async (req, res, next) => {
    const startedAt = Date.now();
    try {
      const output = await executeWebSearchProxy(req.body || {});
      res.json({
        ...output,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      next(error);
    }
  });
}
