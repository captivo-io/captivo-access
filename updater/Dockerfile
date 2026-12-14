# The updater beside a connector (updater/main.go): Docker CLI, the updater
# binary and recipe.sh, nothing else. See main.go for what it does and why it
# takes no input from the network.

# ---- build ----
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build
ARG TARGETOS TARGETARCH
ARG VERSION=dev
WORKDIR /src
# No go.work, as in connector/Dockerfile: updater/go.mod's replace finds tunnel/.
COPY tunnel ./tunnel
COPY updater ./updater
RUN cd updater && CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -ldflags "-X main.Version=${VERSION}" -o /out/updater .

# ---- run ----
# The official Docker CLI image (Alpine): docker, sh, and the busybox tools the
# uninstall recipe uses (sort, xargs, rm). The CLI negotiates the API version
# down to the host's daemon.
# 29 rather than 28: 28's CLI is built with a Go release that has critical
# fixes missing. Checked against a Docker 24 daemon (API 1.43): every command
# recipe.sh and main.go run works. The compose and buildx plugins are never
# used here and carry most of the image's CVEs, so they are removed.
FROM docker:29-cli
RUN apk upgrade --no-cache && rm -rf /usr/local/libexec/docker/cli-plugins
COPY --from=build /out/updater /usr/local/bin/updater
COPY updater/recipe.sh /usr/local/bin/recipe.sh
RUN chmod 755 /usr/local/bin/recipe.sh
ENTRYPOINT ["/usr/local/bin/updater"]
