#!/usr/bin/env bun
// React's development build, which loads unless NODE_ENV says otherwise, adds an entry to the performance
// timeline for every component that renders with new props, and nothing clears it: a window left open for a
// week grew by tens of gigabytes. Seashell runs React's production build. NODE_ENV has to be set before anything
// loads React, so the CLI itself is imported only after.
process.env.NODE_ENV ||= 'production';
await import('./cli-main.tsx');
