# agent-worker

A hosted agent: people chat with a Telegram bot, and the [Pi SDK](https://docs.pi.dev/latest/sdk) runs the agent inside a Cloudflare container, using a shared MCP server and a set of skills. Users install nothing. Containers exist only while someone is being answered.

```
Telegram ──webhook──▶ Worker
                        ├─ /tg/webhook ─▶ AgentSessionDO (one per chat) ─WebSocket─▶ agent container
                        │                   SQLite: session, open prompts,             runner
                        │                   usage. R2: state, output files               └─ Pi
                        ├─ /llm/*  ◀───── model calls, with a session token ──────────────────┘   │
                        │     └─▶ your LLM gateway (real key added here)                          │
                        └─ /mcp, /file ◀─ MCP calls and file downloads, with a session token ─────┘
                              └─▶ McpContainerDO ──▶ MCP container (shared by all chats)
                                                  mcp-front ─┬─▶ the MCP server
                                                             └─▶ a file server
```

| Path | What it is |
|---|---|
| `crates/proto` | Types shared by both sides: WebSocket frames, session tokens |
| `crates/runner` | Runs in the agent container. Launches Pi, relays its output, turns permission prompts into remote requests, packs up state |
| `crates/gateway` | The Worker: Telegram webhook, `/llm` and `/mcp` proxies, `AgentSessionDO`, `McpContainerDO` |
| `crates/mcp-front` | Runs in the MCP container, in front of the MCP server: starts it, serves the files it saves, and routes requests between the two |
| `crates/mcp-example` | Placeholder MCP server so the stack deploys before yours is wired in |
| `containers/agent` | Agent image: runner, pinned Pi SDK, `md2pdf`, `mcp-file`, permission policy, system prompt |
| `containers/mcp` | MCP image: `mcp-front` and the placeholder; point it at your server |
| `skills/` | Skills baked into the agent image |

## Optional paid service

With the optional billing Worker enabled, chat starts closed. Admins independently choose admission for everyone or for a Telegram whitelist, and free or paid chat. Whitelist applicants can send `/apply`. Users can fund wallets with ETH, SOL or Telegram Stars and spend tokens directly or on a subscription. A free weekly tier is optional. The default $2 monthly subscription grants 2 million tokens per week and the admin can adjust its multiplier. The Cloudflare Access-protected dashboard also manages deposit addresses, chat history and files. Deployers enable the optional layer with `BILLING_ENABLED`. [Billing setup and dashboard](billing/README.md)

## How a message is handled

1. Telegram calls `/tg/webhook`. The Worker checks the webhook secret and the user allow-list and hands the update to the chat's `AgentSessionDO`.
2. The session starts its container if needed, restores the previous files and transcript from R2, and opens a WebSocket to the runner.
3. The runner hands the message to a persistent Pi session. The bot streams draft text and shows tool use in Telegram while the turn is running.
4. Tools that need approval go through the runner’s loopback MCP service. The user can allow, remember or deny a request. The same channel delivers answers to `AskUserQuestion` back into the running turn.
5. When the turn ends, the answer is sent, every file created or changed under `/work/out/` during the turn is delivered as a document, and the state is saved to R2. The container is stopped after `IDLE_TTL_SECS`.

### Conversations and going back

The state saved after each turn is a checkpoint of its own: the transcript and `/work` as they were then, at `sessions/<chat>/<conversation>/<time>.tar.gz`. Files, directories and links are in it; a socket or a pipe that a program left in `/work`, and a file its own user may not read, are left out and named in the runner's log. That is what the bot's three commands for conversations work on.

- `/rewind` lists your recent messages. Picking one puts the conversation and the files back to how they were before you sent it; that turn and the later ones are forgotten and their archives deleted.
- `/new` starts an empty conversation and keeps the one you leave.
- `/resume` lists the kept conversations, and picking one continues it where it was left.

All three replace the container, so the next message starts one from the checkpoint. A chat keeps its 10 most recently used conversations and each conversation its 10 newest checkpoints, which is 9 turns that can be undone (`CONVERSATIONS_KEPT` and `CHECKPOINTS_KEPT` in `session.rs`); older ones are deleted from R2. Nothing deletes a conversation on request.

An alarm re-checks every 30 seconds while a turn is open, so an evicted Durable Object or a crashed container is picked up and the turn is run again. A turn is run in three containers at most (`MAX_TURN_RUNS` in `session.rs`): when the third goes away too, as happens to a task that needs more memory than a container has, the turn ends and the chat is told. A new container is given the saved state before it runs anything; if that fails the turn is refused rather than run on an empty disk, and the saved copy is left as it is.

### Long conversations

Pi saves its transcript with the workspace and compacts older messages as the context fills. Set `autoCompactWindow` in `containers/agent/settings.json` to the context supported by your model. The default is 128,000 tokens. On first use of a legacy Claude Code checkpoint, Pi imports user and assistant text from the active conversation branch. Previous tool calls stay in the original transcript and are never executed during import.

### Effort

`/effort` displays the available levels. The chosen level applies to the next turn, including in a warm container, and persists across restarts. Auto uses the provider default. Supported reasoning levels depend on the chosen model.

### Text as it is written

In a private chat the bot shows what Pi is writing as a draft (`sendMessageDraft`): the bubble Telegram draws for a message that is still being typed, with a Stop button on it. Telegram's Bot API has drafts for every bot since version 9.5 and the button since 10.3. A self-hosted server from before that refuses the call, and the turn then goes on without drafts.

- Pi streams text deltas. The runner sends the accumulated text to the Worker, which updates the Telegram draft.
- A draft is a preview that Telegram removes by itself. The answer is still sent as a message when the turn is over, exactly as without drafts, and that is what stays in the chat.
- Text that turns out to come before a tool call is not the answer. It moves into the progress message, as it always did, and the draft is left as Telegram's "Thinking…" placeholder.
- The Stop button does what `/stop` does. Telegram reports the press as a `stopped_message_generation` update, so the webhook has to be registered for it (step 4 under "Deploy").

Groups have no drafts, and neither has a chat the bot is a guest in.

### As a guest in other chats

With Guest Mode switched on for the bot in @BotFather, someone on the allow-list can summon it in any chat without adding it there: by mentioning it in a message, or by replying to one of its messages. Telegram hands the bot that one message (`guest_message`) and the message it replies to, and lets it answer with one message of its own, which it may change afterwards. It sees nothing else of the chat and can send nothing else there. Everything about a guest's turn follows from that.

- **Whose conversation.** What one person asks the bot in one chat is a conversation of its own, with its own container, files, "Always allow" answers and daily budget: session `tg:guest:<chat>:<user>`. Other people in that chat have theirs, the same person has another in every other chat, and none of them is that person's private chat with the bot.
- **What the agent is given.** The message without the mention it starts with, and ahead of it the message it replies to, quoted, since that is usually what the question is about ("@bot summarise this"). A line in front tells the agent that its answer has to fit in one message.
- **One message.** The reply starts as "Working…" and shows the turn's progress. A permission prompt or a clarifying question takes its place, with its buttons, until it is answered, and several prompts are shown one after the other. Everyone in the chat sees what is asked for; only the person who summoned the bot can answer, and anyone else who presses is told so. At the end the answer replaces all of it. An answer too long for one message is cut there and says so, and a request too long to show whole in a prompt is declined, because the file it would be attached as cannot be sent.
- **Many people at once.** Each has a session, so their turns run side by side, and each turn changes its reply as it goes. Telegram refuses calls that come too often and says how long to wait. Progress is left out for that long. The answer is not: it is kept in the session and offered again when the wait is over, for up to 15 minutes, since a guest has nowhere else to say it. A prompt that cannot be shown is declined, as anywhere.
- **Files.** A file written to `/work/out/` goes to the private chat of the person who asked, and the reply says that it did. Telegram lets a bot write only to people who have opened a chat with it, so for anyone else the reply says that the file could not be sent.
- **Commands.** They are sent like anything else, in a message that mentions the bot: `@your_bot /new`, `/resume`, `/rewind`, `/stop`, `/status`, `/effort high`. The lists of `/resume` and `/rewind` are the reply to that message, and it turns into what was picked. They call each message by what the person wrote, without the quoted message and the line for the agent. Anyone in the chat can press such a list, and only the person it was made for gets anywhere: the others are told so. `/effort` on its own names the levels to send and has no buttons, because a level is a setting anyone's session takes, so a press by someone else would have closed the list with a level that person set for themselves.

A press on a guest's button reaches the Worker without the chat it happened in. The button's data names the chat for that reason, and the session is found from it and from who pressed. That costs up to 18 of the 64 bytes a button has, so a `/rewind` button names its conversation by the first 8 characters of the id, which is enough to tell a list of the conversation the chat is in from an older one.

## Develop

```sh
cargo test --workspace          # the runner's tests use a scripted stand-in for the agent
```

### Try Pi locally

Run `npm ci --prefix containers/agent/pi` with Node 24 or newer. `node --test containers/agent/pi/agent.test.mjs` exercises the installed SDK with local provider fixtures, tools and restored chats.

After building the gateway, run `node --test billing/test/mcp-host.mjs` to exercise MCP cold starts, session cleanup and outage recovery in the local Workers runtime.

To exercise the packaged runner, build the gateway and agent image from the repository root. The test sends three Telegram webhook updates through local workerd and Podman. It verifies the Pi process, model replies and conversation recovery after the gateway address changes. The Telegram and model endpoints are local fixtures.

```sh
npm ci
sh crates/gateway/build-release.sh
podman build -t localhost/agent-worker-test -f containers/agent/Dockerfile .
AGENT_TEST_IMAGE=localhost/agent-worker-test node --test billing/test/container.mjs
```

For an interactive runner test, export `PI_BASE_URL`, `PI_API_KEY`, `AGENT_MODEL` and `AGENT_MODEL_API` for your provider. Start the runner from the repository root.

```sh
AGENT_CONFIG_DIR="$PWD/containers/agent" RUNNER_AGENT_BIN="$PWD/containers/agent/pi/main.mjs" \
  RUNNER_WORK_DIR=/tmp/agent/work RUNNER_RUNTIME_DIR=/tmp/agent/run \
  RUNNER_LISTEN=127.0.0.1:8080 cargo run -p agent-runner
```

In a second terminal, run `cargo run -p agent-runner --example drive -- "Create out/hello.md containing a greeting"`. Use `--deny` to exercise a refusal. Hosted containers receive a scoped session token and route all model calls through their Worker.

### Run the Worker without a container engine

`cf dev` needs Docker to run containers. To work on the Worker and session logic without it, put the secrets in `.dev.vars`, start a runner by hand and point every session at it:

```sh
cat > .dev.vars <<'EOF'
TELEGRAM_BOT_TOKEN=…
TELEGRAM_WEBHOOK_SECRET=…
LLM_API_KEY=…
SESSION_TOKEN_SECRET=…
EOF
AGENT_CONFIG_DIR="$PWD/containers/agent" RUNNER_AGENT_BIN="$PWD/containers/agent/pi/main.mjs" \
  RUNNER_LISTEN=127.0.0.1:8080 RUNNER_WORK_DIR=/tmp/agent/work RUNNER_RUNTIME_DIR=/tmp/agent/run \
  cargo run -p agent-runner &
npx cf dev -- --enable-containers=false \
  --var DEV_RUNNER_URL:http://127.0.0.1:8080 --var ALLOWED_TG_USERS:'*'
```

Git ignores `.dev.vars`. Secrets given with `--var` instead work too, but `cf dev` then warns that the ones declared with `bindings.secret()` in `cloudflare.config.ts` are missing. Without a `.dev.vars` it looks for them in the shell's environment, and there a variable with the name of one declared with `bindings.text()` takes that one's place.

`DEV_RUNNER_URL` is for development only: every session is sent to that one runner, and nothing replaces it. A runner belongs to the session that claimed it first, so to try another chat, or a guest's session next to a chat's, restart it; a second session is told that the runner belongs to an earlier start. `/new`, `/resume` and `/rewind` only take effect on it once you restart it with an empty working directory and `AGENT_CLAUDE_SESSION_ID` set to the conversation's id. `TELEGRAM_API_BASE` redirects Bot API calls, for a mock or a self-hosted Bot API server.

The MCP container can be stood in for the same way. Start what runs inside it, then add `--var DEV_MCP_URL:http://127.0.0.1:8090` to the `cf dev` command:

```sh
cargo build -p agent-mcp-example
MCP_FRONT_LISTEN=127.0.0.1:8090 MCP_FRONT_FILES_DIR=/tmp/agent/files \
  cargo run -p agent-mcp-front -- target/debug/agent-mcp-example
```

`DEV_MCP_URL` goes around the Durable Object that starts the MCP container, so `MCP_CONTAINER_ENV` does nothing there: set your server's credentials in the environment of the `mcp-front` you start.

## Deploy

Needs a Workers Paid plan, the Rust toolchain and Docker or Podman for building images. The gateway build script selects the compatible version of `worker-build`.

With podman, put `WRANGLER_DOCKER_BIN="$PWD/containers/docker-via-podman"` in front of the `cf deploy` (or `cf build`) command below (`cf` and its `cf-wrangler` build delegate still read `WRANGLER_DOCKER_BIN`). The wrapper adapts what podman does differently from Docker: two `build` arguments, and the image digest reported after a push, which `cf` uses to tell Cloudflare what to run. Rootless podman needs subordinate id ranges for your user (`grep "^$USER:" /etc/subuid /etc/subgid`), or installing packages inside the image build fails.

1. Configure `LLM_BASE_URL`, `MODEL`, `SMALL_MODEL` and `ALLOWED_TG_USERS` in `cloudflare.config.ts` as needed. Containers use the origin that receives the authenticated Telegram webhook for model and MCP requests. If a reverse proxy exposes only the webhook, set `PUBLIC_ORIGIN` to the reachable origin that serves the gateway's `/llm` and `/mcp` routes. For model-specific compaction settings, see “Long conversations” above.
2. Create the bucket and set the secrets:
   ```sh
   npx cf r2 buckets create --name agent-worker-state
   npx cf workers secrets update TELEGRAM_BOT_TOKEN --type secret_text
   npx cf workers secrets update TELEGRAM_WEBHOOK_SECRET --type secret_text   # any random string
   npx cf workers secrets update LLM_API_KEY --type secret_text               # for a config-managed model provider
   npx cf workers secrets update SESSION_TOKEN_SECRET --type secret_text      # a random string of 16 characters or more
   ```
3. If you enabled billing and want to enter your provider credentials in the dashboard, omit `LLM_BASE_URL` and remove `LLM_API_KEY: bindings.secret()` from `cloudflare.config.ts`. Run `npx cf deploy` (or `npm run deploy`; you can also upload secrets during deploy with `--secrets-file <path>`). It requires every secret declared with `bindings.secret()` in `cloudflare.config.ts`. The first deploy builds and pushes both images, which takes a few minutes. The agent image sets the modes of the files it takes from the checkout itself, so you can close `containers/agent/system.md` or a skill to the other users of the machine you build on; the agent, which is not root in its container, reads them all the same.
4. Set the shell variable `GATEWAY_URL` to the deployed Worker's public HTTPS origin and register the webhook with the same secret.
   ```sh
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -d url="$GATEWAY_URL/tg/webhook" -d secret_token="$TELEGRAM_WEBHOOK_SECRET" \
     -d 'allowed_updates=["message","callback_query","guest_message","stopped_message_generation","pre_checkout_query"]'
   ```
   Telegram sends only the kinds of update named here. A webhook registered before payment or guest updates were supported has to be registered again, or the bot never hears a guest summons or a press on a draft's Stop button. The answer does not say which kinds are in force: for an address and secret it already has, it is "Webhook is already set" whether or not the list changed. `curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"` shows them under `allowed_updates`. If `curl` ends with `URL rejected` after printing the answer, a space got in behind one of the backslashes when the command was pasted, and whatever followed it was not sent.
5. Message the bot in a private chat. With billing disabled, if you are not on the allow-list it replies with your user id; add it to `ALLOWED_TG_USERS` and deploy again. In a group it says nothing to a message of someone the list leaves out: there it may be handed every message, and would answer each of them in front of everybody.
6. To let the bot be summoned in chats it is not a member of, open its settings in @BotFather and switch on Guest Mode. Nothing has to be configured here for it; see "As a guest in other chats".

### The LLM gateway

With billing enabled, open **Admin → Model provider** and choose **OpenAI**, **Anthropic (Claude)**, **xAI (Grok)**, **DeepSeek**, or **Custom compatible provider**. Each named preset fills in the endpoint, API protocol and authentication header. Enter the exact model ID available to your API account and its key. You can edit the suggested values and allow a secondary model. Saving takes effect for the next chat turn, including in a warm conversation. Existing history and files carry forward.

The deployment config (`cloudflare.config.ts`) can also supply the model, protocol, authentication style and credentials. You can override just the model settings against an inherited connection, or use dashboard credentials with deployment model settings. **Use deployment settings** restores the deployment configuration. A dashboard-only deployment can omit the URL and remove `LLM_API_KEY` from the gateway’s `bindings.secret()` declarations.

| Provider API | `LLM_API_FORMAT` | Model endpoint |
| --- | --- | --- |
| DeepSeek and compatible gateways offering Chat Completions | `openai-completions` | `POST /v1/chat/completions` |
| Grok, OpenAI and compatible gateways offering Responses | `openai-responses` | `POST /v1/responses` |
| Anthropic or a Messages-compatible gateway | `anthropic-messages` | `POST /v1/messages` |

For a reseller, enter its full HTTPS API base path, model ID and advertised protocol. The custom preset appends the protocol endpoint directly to that base. The OpenAI, Anthropic and xAI presets also accept a bare origin and supply `/v1`. The endpoint must support streaming and function calls. Paid operation also requires usage reporting. Responses uses inline history with storage disabled. [OpenAI Responses](https://platform.openai.com/docs/api-reference/responses/create) · [Claude API](https://platform.claude.com/docs/en/api/overview) · [xAI Responses](https://docs.x.ai/developers/rest-api-reference/inference/responses) · [DeepSeek API](https://api-docs.deepseek.com/)

The Worker meters each request, including calls after tools run. Anthropic paid mode counts input through `/v1/messages/count_tokens`. For OpenAI-compatible endpoints it reserves against serialized UTF-8 request size plus framing and caps output to the available balance. It settles using reported input, cached input and output. A small wallet can therefore need more funds to start a large prompt than the final charge.

### Your MCP server

The MCP container's entry point is `mcp-front`, not the MCP server. It starts the server given as its command line, and is the only thing listening on the container's open port, `0.0.0.0:8080`. Behind it, on loopback:

| | Default | Reached by |
|---|---|---|
| your MCP server | `127.0.0.1:8081` (`MCP_FRONT_MCP_ADDR`) | every request except `/file` |
| the file server | `127.0.0.1:8082` (`MCP_FRONT_FILES_ADDR`) | `/file` |

To run your own server, put its binary in the image built by `containers/mcp/Dockerfile` and name it as the command after `mcp-front`. It must serve streamable HTTP at `/mcp` on the loopback address above. `mcp-front` sets `MCP_FRONT_MCP_ADDR` in its environment for servers that can read it. Chat requests arrive with `Host: localhost:8080` and an `x-agent-session` header naming the chat, set by the Worker from the verified token.

On a cold start, the gateway opens a separate MCP session without a chat header, completes initialization and requests the tool list if the server advertises tools. It asks the server to close the probe session when one was assigned. Concurrent chats share this check. If the server is still unavailable after 30 seconds, the gateway returns HTTP 503. A later request can start a fresh check.

If the MCP server exits, `mcp-front` exits and the container stops. When the replacement server rejects an expired session, a warm Pi agent reconnects and retries the rejected operation once. If a tool that can change data loses its reply, Pi reports that the outcome is unknown so the user can check whether it took effect.

The container's disk and memory are lost when it stops (`MCP_IDLE_TTL_SECS` after the last request). If your server's shared state cannot be rebuilt, persist it elsewhere or keep the container up.

Keep your server's credentials out of the image: whoever can pull an image has what was copied into it. Make each one a secret of this Worker:

```sh
npx cf workers secrets update MY_SERVER_TOKEN --type secret_text
```

and list their names, comma separated, in the `MCP_CONTAINER_ENV` line that `cloudflare.config.ts` already has under `worker.env`:

```ts
MCP_CONTAINER_ENV: bindings.text("MY_SERVER_TOKEN"),
```

Declare them with `bindings.secret()` in `worker.env` in the same file as well, so that `cf deploy` refuses to deploy while one is not set, and `cf dev` passes them on from `.dev.vars`:

```ts
TELEGRAM_BOT_TOKEN: bindings.secret(),
TELEGRAM_WEBHOOK_SECRET: bindings.secret(),
LLM_API_KEY: bindings.secret(),
SESSION_TOKEN_SECRET: bindings.secret(),
MY_SERVER_TOKEN: bindings.secret(),
```

The MCP container is then started with each of them as an environment variable of the same name, and `mcp-front` passes them on to your server. They are read anew at every start, so a changed secret is in the next container; one that is running keeps the values it was started with until it stops. If one is missing, empty or not text, or is one of the Worker's own secrets, the container is not started at all: requests get a 503 and the log says which variable it was. The agent containers get none of them. A credential that is a file has to become text for this, which is at most 5 KB a secret; your server then writes it back to a file when it starts.

#### Files

The MCP container and the agent containers do not share a disk, so the path of a file your server saved means nothing to an agent as it is. The file server turns that path into a download. A tool that makes a file has to do two things: save it under `MCP_FRONT_FILES_DIR` (also set in the server's environment), and return its path.

```
GET /file?path=<the path the tool returned>
```

Only regular files inside that directory are served, wherever symlinks or `..` in the path lead; everything else is a 404. The Worker forwards `/file` like `/mcp`, after checking the session token. Every chat can fetch every file in the directory.

The agent does not build that request itself. Its image has `mcp-file`, pre-approved like `md2pdf`, and `skills/mcp-files` tells it when to use it:

```sh
mcp-file get '<path>'       # /work/in/<file name>, for the agent to read or use
mcp-file deliver '<path>'   # /work/out/<file name>, which is sent to the user
```

Files over 20 MB are refused (`MCP_FILE_MAX_BYTES` in the agent image's environment), because everything under `/work` is saved with the conversation after each turn. Only fetching exists: there is no way yet for an agent to hand a file to the MCP server.

### What the agent may do

Pi reads `containers/agent/managed-settings.json` and the skills and instructions baked into the image. Workspace edits are allowed. Reads, domain tools and standalone `md2pdf` and `mcp-file` commands follow the deployment’s allow-list. Other shell commands and edits outside the workspace ask for Telegram approval.

The agent can fetch pages with approval. Messages providers supporting Anthropic’s web-search tool can also search with approval. Deployers using other APIs can supply search through the domain MCP server. Project-local extensions and settings are excluded from the hosted runtime.

A prompt can be answered with **Always**. For a shell command that covers the identical command only; for any other tool it covers every later use of that tool, and the button says which. The session keeps these answers, so they last until `/new` or `/resume` even though the container is replaced after every idle period.

A prompt shows the first 1,500 characters of what is asked for: the command, or the tool's input with its shortest fields first, so that a path or an address comes before the content sent to it. A request longer than that is also sent whole, as `request.txt` just above the prompt, because the answer covers all of it. If that file cannot be sent, the request is declined without asking.

### PDFs

The agent never writes a typesetting language. It writes Markdown and runs `md2pdf report.md`, which turns it into a web page with Python's `markdown` library and has Chromium print that page as `/work/out/report.pdf`, so the result does not depend on how capable the model is. Everything about the look is in `containers/agent/md2pdf/style.css`: paper size and margins, the page number, fonts, tables and pictures. Put the Noto CJK variant for your users first in the two font lists at its top (`SC`, `TC`, `JP` or `KR`). As shipped, a table runs on over as many pages as it needs with its header row repeated, and a picture takes at most half the width of the text and 70 mm of its height, so two written on one line stand side by side and a phone screenshot does not take a page; smaller pictures keep their size.

`md2pdf` also reads Markdown as models write it, which is not how the library reads it (`Lines` and `Rows` in the script). A list or a table directly under a line of text is one, items indented by two or three spaces are nested, a code block inside a list item is code, and rows of `| a | b |` written without a header become a table instead of text full of pipes. A line break in the Markdown is a line break in the PDF, as in a chat window, so an address block written one item per line stays that way.

It runs without asking, and a browser can do a good deal more than print. Three things hold it to reading one Markdown file and writing one PDF:

- The page Chromium gets is not the library's. The library passes HTML in the Markdown on as it is written, scripts and frames included, and the agent writes Markdown out of what it has read. `md2pdf` writes the page again from a short list of tags (`Page` in the script), with attributes of its own making and all text escaped. `<br>` is a line break, plain formatting such as `<sub>` is kept, wrappers such as `<div align="center">` are dropped, and anything else is printed as written, so `<customer name>` stays in a letter and a script is so much text.
- A picture has to be a file in the container. One named by a web address is refused, with a message that tells the agent to save it first, and that download is a command the user is asked about. Fetching it from `md2pdf` would hand an address of the agent's choosing to a server of its choosing, which is what `WebFetch` asks for.
- The page carries a content security policy that allows local pictures and its own styles and nothing else, and Chromium is started with name lookup switched off. Either of the two alone keeps a page that got past the above from reaching the network.

Nothing of the agent's is on Chromium's command line: the page is a file `md2pdf` names itself, in a temporary directory, and the PDF is moved to `/work/out` only once it is complete, under the name asked for, whatever directory that name is given with.

Chromium's own sandbox needs the kernel to let an ordinary user make namespaces, which a container often does not. `md2pdf` starts Chromium with it and, if that fails, again with `--no-sandbox`; what holds the page in then is the container.

The image has Debian's `chromium-headless-shell` and not the whole browser. It is the same engine and prints the same PDF, in about a third of the memory: some 270 MB at its peak against 640 MB for a report of five pages. A container's memory is shared with the runner and Pi, and `basic` is 1 GiB.

Pictures are what would not fit. Chromium keeps every picture of a page in memory unpacked, at four bytes to the pixel, until the PDF is written: a report with thirty pictures from a chat took 930 MB. So `md2pdf` gives Chromium a smaller copy of any picture that has more pixels than paper can show (`fitted` in the script, with Pillow). A picture gets two million pixels at most, and less in a document of more than sixteen, because all of them share 32 million. That report then takes 400 MB, and its PDF is 4 MB and not 35. The copies are temporary and the files in `/work` are only read. A photograph stays a JPEG and is turned the way the camera was held; anything else becomes a PNG and keeps what can be seen through. A picture that cannot be read at all in the memory there is, one of more than 40 million pixels that is not a JPEG, is refused with a message for the agent.

What is left is the text, at some 3 MB for a page of tables: 270 MB for five pages and 460 MB for seventy. A report of well over a hundred pages is therefore where `basic` ends; `AGENT_INSTANCE_TYPE: bindings.text("standard-1")` in `cloudflare.config.ts` has 4 GiB. Should memory run out all the same, Chromium has marked its renderer as the first process for the kernel to end, and `md2pdf` then tells the agent that the PDF could not be made. These numbers were measured with Debian's packages in a container on a desktop machine, where nothing limits its memory, not on Cloudflare.

The PDF tool allows 300 seconds per document. Pi gives a standalone PDF command 330 seconds, including startup and cleanup. The user can stop a running turn with `/stop`.

Nothing asks the user before a file in `/work/out` is sent, and it does not matter how it got there: a prompt for `mv notes.md /work/out` is a prompt for a shell command, and says nothing about delivery. So the agent is told to keep its working files in `/work`, by the system prompt, by the skill and by `md2pdf` itself, which says when it has written a PDF that the user is about to receive it and that nothing is left to move.

To try a change without building the image, install Chromium or Chrome and Python's `markdown` and `Pillow` packages, and run `MD2PDF_HOME=containers/agent/md2pdf MD2PDF_OUT_DIR=. python3 containers/agent/md2pdf/md2pdf some.md`. `python3 containers/agent/md2pdf/test_md2pdf.py` runs its tests; the image build runs them too, with the versions the image has.

## Configuration

| Variable | Default | |
|---|---|---|
| `PUBLIC_ORIGIN` | Origin of the authenticated Telegram webhook | Optional address for containers to call the gateway's model and MCP routes |
| `LLM_BASE_URL`, `LLM_API_KEY` | required for model calls unless saved in the dashboard | Provider base URL and its API key. Store the deployment key as a secret. |
| `LLM_API_FORMAT` | `anthropic-messages` | Deployment protocol. The dashboard can select Anthropic Messages, OpenAI Chat Completions or OpenAI Responses. |
| `LLM_AUTH_STYLE` | `bearer` | `bearer` or `x-api-key`. The dashboard model settings can override this. |
| `MODEL`, `SMALL_MODEL` | deployment-specific | Set `MODEL` to the upstream model ID. `SMALL_MODEL` is an optional secondary ID allowed by the proxy. |
| `ALLOWED_TG_USERS` | nobody | Admission with billing disabled. Comma-separated user IDs or `*`. The billing dashboard controls admission when enabled |
| `IDLE_TTL_SECS` | 120 | How long a container stays warm after answering |
| `APPROVAL_TIMEOUT_SECS` | 600 | Unanswered prompts are denied after this |
| `TURN_TIMEOUT_SECS` | 1800 | A turn is interrupted after this |
| `DAILY_TOKEN_BUDGET` | 0 (off) | Fresh tokens per session per UTC day, counted at the `/llm` proxy from what each model call reports. Checked when a message arrives and before every model call, so a turn that uses it up ends there. A session is a chat, or one person's summons of the bot as a guest in one chat, so someone who summons it in several chats has this much in each |
| `BILLING_ENABLED` | false | Enable the optional billing Worker through the `BILLING` service binding |
| `MCP_IDLE_TTL_SECS` | 900 | Idle time before the MCP container stops |
| `AGENT_INSTANCE_TYPE` | `basic` | Container instance tier for per-session agent containers (`lite`, `basic`, `standard-1`..`standard-4`) |
| `MCP_INSTANCE_TYPE` | `lite` | Container instance tier for the shared MCP container (`lite`, `basic`, `standard-1`..`standard-4`) |
| `MCP_CONTAINER_ENV` | none | Comma separated names of secrets or variables the MCP container is started with (see "Your MCP server") |

## Security model

- An agent container holds one credential: a session token that is only accepted by this Worker's `/llm`, `/mcp` and `/file` routes. The gateway key and bot token never leave the Worker.
- The MCP container holds the MCP server's own credentials, if `MCP_CONTAINER_ENV` names any. They come from the Worker's secrets when it starts, not from its image, so a copy of the image does not carry them. Inside the container they are in the environment of `mcp-front` and the server, and whatever the server writes them to. An agent reaches that container only through the server's tools and `/file`, which serves the one directory the server saves files in. The Worker's own secrets are refused there, and the container is not started while one is listed: the gateway key or the key session tokens are signed with would otherwise be in a container that runs someone else's code.
- The agent can read that token, so holding it is not enough. Before acting on one, the proxy asks the chat's session, which refuses a token that is not the one its running container was started with: a token stops working when its container is stopped or replaced, well before its 24 hours are up. For a model call the session also refuses once the day's budget is used up, and the proxy passes on only the selected model API routes and configured model IDs. What is left to someone who copies a token out is what the agent itself could do: model calls on the chat's budget and the chat's MCP calls, while the container runs.
- The runner's control API needs a secret the session sets before any agent process exists, and the runner makes its own memory unreadable to the agent, so the agent cannot approve its own prompts.
- The permission policy is a root-owned managed settings file. Settings the agent writes in its working directory are not loaded.
- The system prompt and the skills are not secret from the people who chat. They are in the agent image, the agent has to read them to work, and reading needs no approval, so it can be asked to show them. Closing those files on the machine that builds the image protects that copy and nothing else.
- Containers currently have outbound internet access. An approved shell command can therefore send data anywhere; keep the pre-approved list short. A command on that list runs with whatever arguments the agent gives it, so it has to be safe with all of them, as `md2pdf` and `mcp-file` are meant to be. The `domain` MCP server is pre-approved as a whole: if its tools return text written by third parties, that text can steer the agent into calling them, and no prompt stands in between. A web page or a search result is such text as well, and `WebFetch` sends whatever is in the address it is given to the host it names, so pre-approving it would let a page have the agent pass on what it has read.
- A permission prompt shows what is being approved, and all of it: a request too long for the message is attached as a file. The file of an output document is uploaded to Telegram under a boundary made up for that upload, so its content cannot add to the request.
- As a guest the bot answers only people on the allow-list, wherever they summon it, and each of them in each chat has a session nobody else reaches. A guest's prompts are in a message the whole chat reads, commands and addresses included, and are answered by the person who summoned the bot alone: a press leads to the session of whoever pressed, which for anyone else is one that never asked. The message a summons replies to is handed to the agent, and it is text by whoever wrote it, like a web page: it can try to steer the agent, and the prompts are what stands in between. Files leave a guest's turn only towards the private chat of the person who asked.
- `SESSION_TOKEN_SECRET` must be at least 16 characters and no secret may be empty; the Worker answers 500 to everything until that is so. A short signing key could be found by trying keys against a token, and an empty webhook secret is what a request without the header presents.
- Nothing a failed model call says reaches a container or the chat. A gateway's error names its site and quotes the ids it knows the request by, and the SDK can include such an error into its answer word for word. So the `/llm` proxy rebuilds every error from its status and its kind (`crates/gateway/src/scrub.rs`): an error status, an `error` event inside a stream, and a status 200 whose body is an error or a page of the gateway's. It also drops every response header but the five that say what the body is and when to retry. The gateway's own words go to the Worker's log, with the chat they belong to, which is where to look when a user reports "The model service had an internal error". The bot, for its part, redacts this Worker's host from outgoing messages so network or SDK errors never expose the gateway's address.
- What a successful model call returns is passed on as it is, ids and model name included. It is not shown in the chat, but it is in the transcript inside the container, which the agent can read.

## Upgrading Pi

The npm lockfile in `containers/agent/pi` pins the SDK and its dependencies. After changing the versions, run the SDK tests, the Rust workspace tests and the compiled gateway integration. The agent image also runs the SDK tests on its own Node version before packaging.

## Not built yet

- Web UI (Leptos) on the same session API.
- Locking containers down to the Worker only (`enableInternet: false` with outbound interception).
- Sending a file from an agent to the MCP server. Files only travel the other way.
- Letting a container sleep while a prompt waits (`defer`), and filesystem snapshots instead of the tar archive.
- One daily budget for a person across the chats they summon the bot in.
- Drafts in the topics of a private chat. A draft is shown without a topic.
