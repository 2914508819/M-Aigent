import { Server, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

// Isolated test process: no files, host credentials, devices or external network.
serveStdio(() => {
  const server = new Server(
    { name: 'm-aigent-stdio-fixture', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler('tools/list', async () => ({
    tools: [
      { name: 'environment', inputSchema: { type: 'object' } },
      { name: 'echo', inputSchema: { type: 'object' } },
    ],
  }));
  server.setRequestHandler('tools/call', async ({ params }) => {
    if (params.name === 'environment') {
      return {
        content: [],
        structuredContent: {
          pid: process.pid,
          cwd: process.cwd(),
          parentOnlyPresent: process.env.M_AIGENT_MCP_PARENT_ONLY_FIXTURE !== undefined,
          explicitPresent: process.env.M_AIGENT_MCP_EXPLICIT_FIXTURE === 'fixture-explicit-env',
        },
      };
    }
    if (params.name === 'echo') {
      return {
        content: [{ type: 'text', text: String(params.arguments?.value ?? '') }],
        _meta: { fixture: true },
      };
    }
    throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Fixture tool not found');
  });
  return server;
});
