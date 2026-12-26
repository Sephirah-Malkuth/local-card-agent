import * as bootstrap from './bootstrap.mjs';

export const info = {
  id: 'local-card-agent',
  name: 'Local Card Agent',
  description:
    'Mobile-first SillyTavern 1.19+ local Agent card-writing backend (async, multi-user isolated, zero-key-persistence).',
};

/**
 * @param {import('express').Router} router
 * @returns {Promise<void>}
 */
export async function init(router) {
  await bootstrap.init(router);
}

/**
 * @returns {Promise<void>}
 */
export async function exit() {
  await bootstrap.exit();
}

export default {
  info,
  init,
  exit,
};
