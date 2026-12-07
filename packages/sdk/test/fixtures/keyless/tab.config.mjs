/**
 * The keyless pattern the documentation tells people to write.
 *
 * The strategy is a factory rather than an object precisely so that the signer is
 * built only when something is about to settle. When it cannot be built the
 * factory declines, and every read - discovery, status, doctor - still has to
 * work, with the Agent, the indexer URL and the Service endpoints intact.
 *
 * The real form of this reads a signing key out of the environment. This one is
 * switched by a global instead, because what is under test is that a declining
 * factory is handled, not why it declined - and inventing a signing-key variable
 * for a fixture would put a name in the tracked environment contract that no
 * consumer of this package will ever set.
 */
export default {
  agent: "me1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5v3phyt",
  indexerUrl: "http://indexer.example",
  services: [
    {
      serviceId: "tab.demo.a",
      name: "Demo service A",
      endpoint: "http://service.example",
    },
  ],
  strategies: [
    () => {
      if (globalThis.__tabKeylessFixtureSigner !== true) return undefined;
      return {
        id: "fixture-mec",
        chainIds: ["mechain_400-1"],
        supports: () => true,
        quote: async () => ({ ok: true, value: {} }),
        settle: async () => ({ ok: true, value: {} }),
      };
    },
  ],
};
