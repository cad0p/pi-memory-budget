// One provider registration at session_start: counted as a C5 provider
// registration and at least one C6 snapshot rebuild. Never selected as a model,
// never called: registration alone is the shape under test.
export default function (pi) {
  pi.on("session_start", async () => {
    pi.registerProvider("fx-provider", {
      name: "Freeze fixture provider",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "fixture",
      api: "openai-completions",
      models: [
        {
          id: "fx-model",
          name: "fx model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1000,
          maxTokens: 100,
        },
      ],
    });
  });
}
