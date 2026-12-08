// Unrelated persistence/capability tests explicitly replace the model boundary.
// Embedded-runtime and server-gateway suites exercise the real lifecycle separately.
export function idleGateway() {
  return {
    status: () => ({ mode: 'fixture', connected: false, inference: 'not_tested' }),
    close: async () => {},
  };
}
