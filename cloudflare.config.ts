import { bindings, defineConfig, defineContainer, exports } from "cf/config";

// One agent container per session with a turn in progress or just finished: per chat,
// and per user who summons the bot as a guest in a chat.
const agentContainer = defineContainer({
  name: "agent-worker-agentsessiondo",
  schedulingPolicy: "durable-object",
  images: {
    base: {
      dockerfile: "./containers/agent/Dockerfile",
      buildContext: ".",
    },
  },
});

// The MCP server every agent shares.
const mcpContainer = defineContainer({
  name: "agent-worker-mcpcontainerdo",
  schedulingPolicy: "durable-object",
  images: {
    base: {
      dockerfile: "./containers/mcp/Dockerfile",
      buildContext: ".",
    },
  },
});

export default defineConfig(({ mode }) => {
  if (mode === "billing") {
    return {
      worker: {
        name: "agent-worker-billing",
        entrypoint: "./billing/src/worker.js",
        compatibilityDate: "2026-10-01",
        // Do not expose <name>.<subdomain>.workers.dev; serve from a custom domain instead:
        // domains: ["billing.example.com"],
        workersDev: false,
        previewUrls: false,
        // Local `cf dev` requests simulate a successful Access sign-in.
        access: {
          dev: {
            aud: "local-billing-admin",
          },
        },
        exports: {
          BillingLedger: exports.durableObject({ storage: "sqlite" }),
        },
        env: {
          // Admin → Deposit addresses works without default vars. To supply deployment
          // defaults, uncomment the address for each network you want to accept.
          // Set the corresponding ETH_RPC_URL or SOL_RPC_URL separately as a Worker secret.
          // Chat starts closed. Choose admission and billing separately in Plan settings.
          // ETH_RECIPIENT: bindings.text("your-public-ethereum-address"),
          // SOL_RECIPIENT: bindings.text("your-public-solana-address"),
          LEDGER: bindings.durableObject({
            worker: "agent-worker-billing",
            exportName: "BillingLedger",
          }),
          // Use the gateway's existing bucket for authenticated access to generated files.
          STATE: bindings.r2({ name: "agent-worker-state" }),
        },
      },
    };
  }

  return {
    worker: {
      name: "agent-worker",
      entrypoint: "./crates/gateway/build/index.js",
      compatibilityDate: "2026-10-01",
      // Do not expose <name>.<subdomain>.workers.dev; serve from a custom domain instead:
      // domains: ["agent.example.com"],
      workersDev: false,
      previewUrls: false,
      observability: {
        enabled: true,
      },
      exports: {
        AgentSessionDO: exports.durableObject({
          storage: "sqlite",
          container: agentContainer,
        }),
        McpContainerDO: exports.durableObject({
          storage: "sqlite",
          container: mcpContainer,
        }),
        // Durable Object container scheduling requires replacement DO classes/namespaces.
        // Dropping the legacy classes discards their old SQLite session state.
        SessionDO: exports.durableObject({ state: "deleted" }),
        McpHostDO: exports.durableObject({ state: "deleted" }),
      },
      env: {
        // Secrets, set with `cf workers secrets update <NAME> --type secret_text --text ...`
        // (or uploaded during deploy with `cf deploy --secrets-file <path>`):
        //   TELEGRAM_BOT_TOKEN       from @BotFather
        //   TELEGRAM_WEBHOOK_SECRET  any random string; also given to Telegram's setWebhook
        //   LLM_API_KEY              credential for the LLM gateway
        //   SESSION_TOKEN_SECRET     a random string of 16 characters or more; signs the tokens
        //                            containers hold
        // `cf deploy` refuses to deploy while a required secret is not set, rather than leave
        // the Worker answering 500 to everything. Declare the secrets MCP_CONTAINER_ENV lists here
        // too: `cf dev` takes from `.dev.vars` only the secrets declared here.
        // With billing enabled, you can omit LLM_API_KEY from this list and set the URL
        // and key together in Admin → Model provider.
        TELEGRAM_BOT_TOKEN: bindings.secret(),
        TELEGRAM_WEBHOOK_SECRET: bindings.secret(),
        LLM_API_KEY: bindings.secret(),
        SESSION_TOKEN_SECRET: bindings.secret(),

        // Containers use the origin of the authenticated Telegram webhook by default.
        // Set this only when containers should call a different public address serving this gateway.
        // PUBLIC_ORIGIN: bindings.text("https://gateway.example.com"),
        // Pi connects through the Worker using anthropic-messages, openai-completions or openai-responses.
        LLM_API_FORMAT: bindings.text("anthropic-messages"),
        LLM_BASE_URL: bindings.text("https://llm-gateway.example.com"),
        // "bearer" sends `Authorization: Bearer <LLM_API_KEY>`, "x-api-key" sends that header.
        LLM_AUTH_STYLE: bindings.text("bearer"),
        // Provider model IDs. Pi uses MODEL. SMALL_MODEL is an optional secondary ID allowed by the proxy.
        MODEL: bindings.text("claude-sonnet-5-5"),
        SMALL_MODEL: bindings.text("claude-haiku-5-5"),
        // Comma separated Telegram user ids, or "*" for anyone. Empty admits nobody.
        ALLOWED_TG_USERS: bindings.text(""),
        // Seconds an agent container stays warm after answering.
        IDLE_TTL_SECS: bindings.text("120"),
        APPROVAL_TIMEOUT_SECS: bindings.text("600"),
        TURN_TIMEOUT_SECS: bindings.text("1800"),
        // Fresh tokens (cache reads excluded) per session per UTC day; "0" is unlimited. Model
        // calls are refused once it is used up, in the middle of a turn too. A session is a chat,
        // or one user's summons of the bot as a guest in one chat.
        DAILY_TOKEN_BUDGET: bindings.text("0"),
        MCP_IDLE_TTL_SECS: bindings.text("900"),
        // Hardware tiers passed to `ctx.container.start()`. Valid values are "lite", "basic",
        // "standard-1", "standard-2", "standard-3" and "standard-4".
        AGENT_INSTANCE_TYPE: bindings.text("basic"),
        MCP_INSTANCE_TYPE: bindings.text("lite"),
        // Enable only after deploying the billing Worker (`--mode billing`) and binding GatewayBilling below.
        BILLING_ENABLED: bindings.text("false"),
        // Names of secrets (or variables) the MCP container is started with, comma separated:
        // the MCP server's credentials, which must not be in its image.
        MCP_CONTAINER_ENV: bindings.text(""),

        SESSION: bindings.durableObject({
          worker: "agent-worker",
          exportName: "AgentSessionDO",
        }),
        MCP_HOST: bindings.durableObject({
          worker: "agent-worker",
          exportName: "McpContainerDO",
        }),

        // Session state archives and the files agents produce.
        STATE: bindings.r2({ name: "agent-worker-state" }),

        // Optional paid service. See billing/README.md before enabling BILLING_ENABLED.
        // BILLING: bindings.worker({
        //   worker: "agent-worker-billing",
        //   exportName: "GatewayBilling",
        // }),
      },
    },
    containers: [agentContainer, mcpContainer],
  };
});
