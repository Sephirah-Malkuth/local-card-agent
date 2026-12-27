import { fetchCustomModelsProxy, streamCustomLlmProxy } from '../llm-proxy.mjs';

export function registerLlmRoutes(router) {
  router.post('/llm/stream', async (req, res, next) => {
    try {
      await streamCustomLlmProxy(req, res, req.body || {});
    } catch (error) {
      next(error);
    }
  });

  router.post('/llm/models', async (req, res, next) => {
    try {
      const result = await fetchCustomModelsProxy(req.body || {}, { req, res });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });
}
