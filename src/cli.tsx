#!/usr/bin/env bun
import React from 'react';
import { render } from 'ink';
import App from './app.tsx';
import AIProviderPicker from './AISettings.tsx';
import { loadConfig, updateMeetingConfig } from './config.ts';
import { CLI_HELP, parseCliArgs } from './cli-args.ts';
import { executeCliCommand } from './cli-runtime.ts';
import { withNewerEngine } from './humain-client.ts';
import { RELOAD_EXIT_CODE } from './window-update.ts';

try {
  const command = parseCliArgs(process.argv.slice(2));
  if (command.kind === 'help') {
    process.stdout.write(CLI_HELP);
  } else if (command.kind === 'ai-setup') {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run seashell ai setup in a terminal, or use seashell meeting setup --backend <backend> --model <model>.');
    let saved: string | undefined;
    const ui = render(<AIProviderPicker current={loadConfig().meeting}
      onClose={() => ui.unmount()}
      onSave={(patch) => {
        updateMeetingConfig(patch);
        saved = `Meeting AI roles saved · ${patch.mode === 'hybrid' ? 'Live analysis + final notes' : patch.mode === 'streaming' ? 'Live analysis only' : 'Final notes only'}`;
        ui.unmount();
      }} />);
    await ui.waitUntilExit();
    if (saved) process.stdout.write(saved + '\n');
  } else if (command.kind === 'setup' && !command.json && process.stdin.isTTY && process.stdout.isTTY) {
    // A person at a terminal goes on from the defaults to the guided setup; scripts and installers stop at the defaults.
    process.exitCode = await executeCliCommand(command);
    process.stdout.write('\x1B[2J\x1B[0f');
    render(<App guide />);
  } else if (command.kind === 'tui') {
    process.stdout.write('\x1B[2J\x1B[0f');
    const ui = render(<App libraryDir={command.libraryDir} />);
    await ui.waitUntilExit();
    // A window that stepped aside for a newer Seashell has put the terminal back; it leaves now, whatever
    // else is still winding down, so the launcher can open the newer one in its place.
    if (process.exitCode === RELOAD_EXIT_CODE) process.exit(RELOAD_EXIT_CODE);
  } else {
    process.exitCode = await executeCliCommand(command);
  }
} catch (error) {
  process.stderr.write(`${withNewerEngine(error)}\n`);
  process.exitCode = 1;
}
