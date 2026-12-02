export async function loadCreateAgentClient() {
  const agentLibDir = String(process.env.PLOINKY_AGENT_LIB_DIR || '/Agent').replace(/\/+$/, '');
  const candidates = [
    `${agentLibDir}/client/AgentMcpClient.mjs`,
    new URL('../../../ploinky/Agent/client/AgentMcpClient.mjs', import.meta.url).href
  ];
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate);
      if (typeof mod.createAgentClient === 'function') {
        return mod.createAgentClient;
      }
    } catch (_) {}
  }
  throw new Error('unable to load Ploinky agent-to-agent client.');
}
