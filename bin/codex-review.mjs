// Codex merges MCP tables from its local config, even when given an empty table.
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function restrictMcp(allowed, cwd = process.cwd()) {
  const args = ['--disable', 'apps'];
  const servers = JSON.parse(execFileSync('codex', [...args, 'mcp', 'list', '--json'], { cwd, encoding: 'utf8' }));
  for (const { name, enabled, transport } of servers) {
    if (!enabled || allowed.includes(name)) continue;
    if (!/^[\w-]+$/.test(name)) throw new Error('Unsupported MCP server name');
    // Plugin servers need a valid transport even when disabled. Keep credentials out of launch arguments.
    const inert = transport.type === 'stdio' ? 'command="/usr/bin/false"' : 'url="http://127.0.0.1/"';
    args.push('-c', `mcp_servers.${name}={enabled=false,${inert}}`);
  }
  return args;
}

export function runReview(args = []) {
  const child = spawnSync('codex', [...restrictMcp([]), 'exec', '--ephemeral', '--sandbox', 'read-only', ...args, '-'], { stdio: 'inherit' });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (!args.every((value, i) => ['--json', '--skip-git-repo-check', '-o'].includes(value) || (args[i - 1] === '-o' && !value.startsWith('-'))))
    throw new Error('Expected [--json] [--skip-git-repo-check] [-o report-path]');
  process.exitCode = runReview(args);
}
