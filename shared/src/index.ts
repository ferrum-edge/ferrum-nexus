/**
 * `@ferrum-nexus/shared` — zero-dependency types and constants consumed by
 * both the Nexus server (`server/`) and the web SPA (`web/`).
 *
 * This workspace must be built before typechecking or testing the others,
 * because its `main`/`types` point at `dist/`.
 */

export * from './roles.js';
export * from './error-codes.js';
export * from './html.js';
export * from './constants.js';
export * from './entities.js';
export * from './plugins.js';
export * from './publishing.js';
export * from './sso.js';
export * from './api-contract.js';
export * from './openapi.js';
export * from './yaml-spec.js';
export * from './agents.js';
export * from './service-manifest.js';
export * from './csp.js';
