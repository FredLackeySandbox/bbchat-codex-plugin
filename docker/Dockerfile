FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    CODEX_HOME=/agent-data/codex-home \
    CODEX_WORKSPACE=/agent-data/workspace \
    BBCHAT_SESSIONS_FILE=/agent-data/sessions.json

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl git && \
    rm -rf /var/lib/apt/lists/*

# Install latest official OpenAI Codex CLI
RUN npm install -g @openai/codex@latest && codex --version

WORKDIR /opt/bbchat-codex
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY skills ./skills
COPY tests ./tests
COPY docker/boot-with-bbchat.sh /usr/local/bin/boot-with-bbchat.sh

RUN chmod +x /opt/bbchat-codex/bin/bbchat-codex.mjs /usr/local/bin/boot-with-bbchat.sh && \
    ln -sf /opt/bbchat-codex/bin/bbchat-codex.mjs /usr/local/bin/bbchat-codex && \
    npm test

ENTRYPOINT ["/usr/local/bin/boot-with-bbchat.sh"]
