import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DEFAULT_WORKSPACE_ID,
  PLUGIN_ID,
  PLUGIN_VERSION,
} from '../../shared/constants.js';
import { ensureWorkspaceDirs } from '../user-workspace.mjs';
import { getTwStatus } from '../tw-updater.mjs';
import { getSsrfPolicySummary } from '../net-guard.mjs';

const execFile = promisify(execFileCb);

let pythonProbeCache = null;
let pythonProbeAt = 0;

async function probePython3() {
  const now = Date.now();
  if (pythonProbeCache && now - pythonProbeAt < 60_000) {
    return pythonProbeCache;
  }
  try {
    const { stdout, stderr } = await execFile('python3', ['--version'], {
      timeout: 3000,
      shell: false,
    });
    const text = String(stdout || stderr || '').trim();
    pythonProbeCache = { available: true, version: text || 'python3' };
  } catch {
    pythonProbeCache = { available: false, version: null };
  }
  pythonProbeAt = now;
  return pythonProbeCache;
}

export function registerHealthRoutes(router) {
  router.get('/health', async (req, res, next) => {
    try {
      const userCtx = req.lcaUser;
      await ensureWorkspaceDirs(userCtx, DEFAULT_WORKSPACE_ID);
      const [python3, twStatus] = await Promise.all([
        probePython3(),
        getTwStatus(userCtx),
      ]);

      const relPluginPath = path.relative(process.cwd(), userCtx.pluginRoot).replace(/\\/g, '/');
      const workspacePathDisplay =
        relPluginPath && !relPluginPath.startsWith('..') && !path.isAbsolute(relPluginPath)
          ? `./${relPluginPath}`
          : `<dataRoot>/${userCtx.handle}/${PLUGIN_ID}`;

      res.json({
        ok: true,
        pluginId: PLUGIN_ID,
        version: PLUGIN_VERSION,
        userHandle: userCtx.handle,
        isolationActive: true,
        workspacePathDisplay,
        nodeVersion: process.version,
        python3,
        nodePngFallbackAvailable: true,
        ssrfPolicy: getSsrfPolicySummary(),
        twWorkspace: twStatus,
        defaultWorkspaceId: DEFAULT_WORKSPACE_ID,
      });
    } catch (error) {
      next(error);
    }
  });
}
