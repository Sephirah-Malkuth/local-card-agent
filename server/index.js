'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

let loadedBootstrap = null;

const info = {
  id: 'local-card-agent',
  name: 'Local Card Agent',
  description: 'Mobile-first SillyTavern 1.19+ local Agent card-writing backend (async, multi-user isolated, zero-key-persistence).',
};

/**
 * @param {import('express').Router} router
 * @returns {Promise<void>}
 */
async function init(router) {
  const bootstrapUrl = pathToFileURL(path.join(__dirname, 'bootstrap.mjs')).href;
  loadedBootstrap = await import(bootstrapUrl);
  await loadedBootstrap.init(router);
}

/**
 * @returns {Promise<void>}
 */
async function exit() {
  if (loadedBootstrap && typeof loadedBootstrap.exit === 'function') {
    await loadedBootstrap.exit();
  }
}

module.exports = {
  info,
  init,
  exit,
};
