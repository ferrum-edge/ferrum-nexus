# Same qualified Node base as the existing deterministic acceptance upstream.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
WORKDIR /fixture
COPY controlled.mjs probe.mjs ./
CMD ["node", "controlled.mjs"]
