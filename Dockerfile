FROM node:20-bookworm-slim

WORKDIR /workspace

ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
        NPM_CONFIG_AUDIT=false \
        NPM_CONFIG_CACHE=/home/node/.npm

RUN mkdir -p /workspace/node_modules /home/node/.npm \
    && chown -R node:node /workspace /home/node

EXPOSE 3000

CMD ["bash", "/workspace/docker/entrypoint.sh"]
