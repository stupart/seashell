#!/usr/bin/env bun
// The launcher (the repository's `seashell` script) sets NODE_ENV=production before bun starts, so the app runs
// React's production build. It cannot be set here: bun has already chosen its JSX transform by now, and production
// React has no jsxDEV for it (rc39 crashed on open). Run directly, the app keeps whatever NODE_ENV it was given.
await import('./cli-main.tsx');
