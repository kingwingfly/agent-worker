# The agent runner, its pinned Pi runtime and the tools the deployed skills use.

FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p agent-runner --bin runner

FROM node:24-bookworm-slim AS pi
WORKDIR /opt/agent-pi
COPY containers/agent/pi/package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY containers/agent/pi/*.mjs ./
RUN node --test agent.test.mjs && rm agent.test.mjs

FROM debian:bookworm-slim
COPY --from=pi /usr/local/bin/node /usr/local/bin/node
COPY --from=pi /opt/agent-pi /opt/agent-pi
# tini reaps the processes an agent's shell commands leave behind.
#
# md2pdf turns the agent's Markdown into a web page with python3-markdown and has
# Chromium print it. chromium-headless-shell is Chromium without its window: it prints
# the same page as the whole browser in a third of the memory, and the container's
# memory is shared with Pi. For the same reason md2pdf makes large pictures
# smaller before Chromium sees them, with python3-pil. poppler-utils gives md2pdf the
# page count it reports. Chromium brings no fonts, so the ones here are what a PDF is
# set in.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git ripgrep python3 python3-markdown python3-pil xz-utils \
      tini poppler-utils chromium-headless-shell fonts-noto-cjk fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

# Everything the agent user writes at run time is under /work or its home directory.
# Nothing may be prepared under /run: Cloudflare mounts a fresh one over it when the
# container starts, and the agent user cannot create directories there.
RUN useradd --create-home --uid 1000 agent \
 && mkdir -p /work/out \
 && chown -R agent:agent /work

COPY --from=build /src/target/release/runner /usr/local/bin/runner
COPY containers/agent/managed-settings.json containers/agent/settings.json containers/agent/system.md /etc/agent/
COPY containers/agent/md2pdf/md2pdf /usr/local/bin/md2pdf
COPY containers/agent/mcp-file /usr/local/bin/mcp-file
COPY containers/agent/md2pdf/style.css containers/agent/md2pdf/test_md2pdf.py \
     /etc/agent/md2pdf/
COPY skills/ /etc/agent/skills/
COPY containers/agent/CLAUDE_agent.md /etc/agent/instructions.md
RUN chmod -R u=rwX,go=rX /etc/agent /opt/agent-pi \
 && chmod 755 /usr/local/bin/md2pdf /usr/local/bin/mcp-file /opt/agent-pi/main.mjs \
 && ln -s /opt/agent-pi/main.mjs /usr/local/bin/agent-pi

USER agent
# Fail the build, not a user's request, if the PDF toolchain does not fit together.
# md2pdf's own tests come first, run with the libraries and the Chromium of this image:
# md2pdf runs without the user being asked, and they are what says that nothing in a
# Markdown file reaches Chromium but text, a short list of tags and pictures that are
# files here, none of them larger than the container has memory for.
RUN python3 /etc/agent/md2pdf/test_md2pdf.py
# Then one document through the command as the agent runs it. It has to come out as a
# page, set in the font the style sheet names first. The name is looked for in the PDF
# itself: Chromium writes these fonts as Type 3, and the pdffonts of this Debian shows
# no name for one of those. Chromium is started twice for the document where the
# builder allows no sandbox, as md2pdf does wherever that is so.
RUN printf '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1600"/>' > /tmp/check.svg \
 && printf '# Check\n\n| a | b |\n|---|---|\n| 中文 | ok |\n\n![check](check.svg)\n' > /tmp/check.md \
 && md2pdf /tmp/check.md check.pdf | grep -F '(1 page)' \
 && grep -a -q '/FontName /[A-Z+]*NotoSansCJK' /work/out/check.pdf \
 && rm /tmp/check.md /tmp/check.svg /work/out/check.pdf
# The file helper has to be runnable, and to refuse what is not a file before it
# contacts anything.
RUN mcp-file get .. 2>/dev/null; [ "$?" -eq 1 ]
ENV HOME=/home/agent
RUN node --check /usr/local/bin/agent-pi \
 && test -r /etc/agent/system.md && test -r /etc/agent/instructions.md
WORKDIR /work
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/runner"]
