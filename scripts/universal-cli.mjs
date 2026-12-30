// Runs before Tauri bundles the app. For a universal macOS build Tauri joins the two architectures of the app itself, but
// not of the second program, lowpo-cli, and then does not find it. Does nothing for any other target.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.env.TAURI_ENV_TARGET_TRIPLE === 'universal-apple-darwin') {
  const program = (target) => fileURLToPath(new URL(`../src-tauri/target/${target}/release/lowpo-cli`, import.meta.url));
  const parts = ['aarch64-apple-darwin', 'x86_64-apple-darwin'].map(program);
  execFileSync('lipo', ['-create', '-output', program('universal-apple-darwin'), ...parts], { stdio: 'inherit' });
}
