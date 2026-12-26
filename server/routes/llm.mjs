import { streamCustomLlmProxy } from '../llm-proxy.mjs';

export function registerLlmRoutes(router) {
  router.post('/llm/stream', async (req, res, next) => {
    try {
      await streamCustomLlmProxy(req, res, req.body || {});
    } catch (error) {
      next(error);
    }
  });
}
