# The reference image of the docker sandbox (TASK-M4CA, docs/sandbox.md): what an area's container runs.
#
# It holds what the sandbox needs (sh and the tools its stop walks /proc with), git for the run's commits, and the
# engines kodel starts. A project adds its own toolchain on top (FROM this image). The container runs as the node's
# user with a read-only root; HOME is the area's private home, mounted from the node.
#
#   docker build -t kodel/agent:1 images/agent
#   # then in <state base>/projects.yaml:  executor: { sandbox: { mode: docker, docker: { image: kodel/agent:1 } } }
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.337
ARG CODEX_VERSION=0.165.0
ARG OPENCODE_VERSION=2.0.32

RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends \
       git ca-certificates curl ripgrep procps unzip \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

RUN npm install -g --no-fund --no-audit \
       "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
       "@openai/codex@${CODEX_VERSION}" \
       "@opencode/cli@${OPENCODE_VERSION}" \
    && npm cache clean --force

# A home that exists for a process started before kodel mounts the private one (the image's own checks).
ENV HOME=/tmp
CMD ["sh"]
