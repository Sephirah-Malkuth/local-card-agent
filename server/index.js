/**
 * SillyTavern 1.19+ runs with `"type": "module"` in its root package.json and loads
 * Server Plugins via dynamic ESM `import()`. Re-export from `./index.mjs` so both
 * `server/index.mjs` and `server/index.js` work cleanly as ES Modules.
 */
export { info, init, exit, default } from './index.mjs';
