/**
 * antigravity-workbench-theme · User Custom Runtime Hook (Hot-Reloaded)
 *
 * Executed inside the workbench window with `(ctx, themeCtx)` whenever
 * `user/custom.js` changes or Antigravity reloads.
 *
 * Available on `ctx`:
 *   - ctx.version           Current bundle build version
 *   - ctx.telemetryLayout   'compact' | 'detailed'
 *   - ctx.metrics           Latest parsed session telemetry payload
 *   - ctx.onCleanup(fn)     Register teardown callback before hot-reload
 */
