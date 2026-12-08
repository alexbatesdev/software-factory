// W-686: one stream-supervisor tool set (config.streamTools), rendered for each agent, so a stream's tooling never depends on
// whether Claude or Codex runs it. Pure: the caller reads and writes the files.
import { toolsFor } from '../mcp/server.mjs';

/** Every tool a stream supervisor holds, as Claude names them: builtins, its factory tools, then each server's named reads. */
export function claudeTools(st) {
  return [...(st.builtin || []), ...toolsFor('stream-supervisor').map(t => `mcp__software-factory__${t.name}`),
    ...Object.entries(st.mcp || {}).flatMap(([server, tools]) => tools.map(t => `mcp__${server}__${t}`))];
}

/** The role file with its tools line rewritten to the set. */
export const withToolsLine = (roleFile, st) => roleFile.replace(/^tools: .*$/m, `tools: ${claudeTools(st).join(', ')}`);

/** What a role file's tools line lacks and has beyond the set. */
export function toolsDrift(roleFile, st) {
  const have = (roleFile.match(/^tools: (.*)$/m)?.[1] || '').split(',').map(t => t.trim()).filter(Boolean), want = claudeTools(st);
  return { missing: want.filter(t => !have.includes(t)), extra: have.filter(t => !want.includes(t)) };
}

/**
 * The -c overrides a Codex supervisor seat starts with: each listed server limited to its named tools (enabled_tools),
 * a server Codex lacks defined from st.servers. Only named tools on available servers are included.
 */
export const codexServers = st => Object.entries(st.mcp || {}).filter(([server, tools]) => tools.length && st.servers?.[server]?.loggedIn !== false);

export function codexOverrides(st) {
  // A server not yet logged in for Codex is left out, so a seat never starts at an auth prompt (the W-669 class).
  return codexServers(st).flatMap(([server, tools]) => [
    ...(st.servers?.[server]?.url ? ['-c', `mcp_servers.${server}.url="${st.servers[server].url}"`] : []),
    '-c', `mcp_servers.${server}.enabled_tools=${JSON.stringify(tools)}`]);
}
