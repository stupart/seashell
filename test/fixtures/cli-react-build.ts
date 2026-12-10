// The React build the CLI loads, without running a command: --help only prints.
process.argv.splice(2, Infinity, '--help');
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
await import('../../src/cli.tsx');
process.stdout.write = write;
const builds = Object.keys(require.cache).flatMap((path) => /[\\/]react[\\/]cjs[\\/]react\.(production|development)\.js$/u.exec(path)?.[1] ?? []);
console.log(JSON.stringify({ builds, nodeEnv: process.env.NODE_ENV ?? null }));
