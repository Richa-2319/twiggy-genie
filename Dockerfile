# Railway runs this image on Linux amd64. Keep the pinned runner and model off the SQLite volume.
FROM debian:bookworm-slim AS inference
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
WORKDIR /tmp/runner
RUN curl -fsSL --retry 3 -o llama.tar.gz \
      https://github.com/ggml-org/llama.cpp/releases/download/b13648/llama-b13648-bin-ubuntu-x64.tar.gz \
    && echo "56a6b07a0cbaf54452211f8b508f8c87b4b83b2dc93b86f491bf928a309291e0  llama.tar.gz" | sha256sum -c - \
    && tar -xzf llama.tar.gz --strip-components=1 \
    && mkdir -p /opt/llama \
    && cp -a llama-server libllama-server-impl.so libllama.so* libllama-common.so* libmtmd.so* \
       libggml.so* libggml-base.so* libggml-cpu-*.so /opt/llama/ \
    && cp LICENSE /opt/llama/LICENSE-llama.cpp
WORKDIR /opt/llama
RUN base=https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67 \
    && curl -fsSL --retry 3 -o LICENSE-Qwen "$base/LICENSE" \
    && echo "832dd9e00a68dd83b3c3fb9f5588dad7dcf337a0db50f7d9483f310cd292e92e  LICENSE-Qwen" | sha256sum -c - \
    && curl -fsSL --retry 3 -o qwen.gguf "$base/qwen2.5-0.5b-instruct-q4_0.gguf" \
    && echo "7671c0c304e6ce5a7fc577bcb12aba01e2c155cc2efd29b2213c95b18edaf6ed  qwen.gguf" | sha256sum -c -

FROM node:24-bookworm-slim
RUN --mount=type=tmpfs,target=/var/lib/apt/lists \
    apt-get update && apt-get install -y --no-install-recommends libgomp1 libssl3
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=inference /opt/llama /opt/llama
ENV TWIGGY_LLM_BIN=/opt/llama/llama-server TWIGGY_MODEL_PATH=/opt/llama/qwen.gguf
RUN "$TWIGGY_LLM_BIN" --version && test -r "$TWIGGY_MODEL_PATH"
COPY src ./src
COPY public ./public
COPY data ./data
RUN mkdir -p /app/var && chown node:node /app/var
USER node
ENV NODE_ENV=production PORT=3000 DATABASE_PATH=/app/var/twiggy.sqlite
EXPOSE 3000
CMD ["node", "src/server.js"]
