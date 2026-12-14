#!/bin/sh
# Verify a Captivo image's signature and its signed SBOM before running it.
#
#   verify-image.sh COSIGN_PUB IMAGE[:TAG|@DIGEST]...
#
# Needs docker (cosign runs from an image pinned by digest). A private
# registry login is read from DOCKER_CONFIG (or ~/.docker). Exits non-zero at
# the first image that does not verify.
set -eu
[ $# -ge 2 ] || { echo "usage: $0 COSIGN_PUB IMAGE..." >&2; exit 2; }
pub=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
shift
COSIGN=ghcr.io/sigstore/cosign/cosign:v3.1.6@sha256:7d08ec40d6f6fd9ced81a498c367ee6d4dd90d73218f58a791f78661bdbef769
dcfg=${DOCKER_CONFIG:-$HOME/.docker}
http=
[ "${ALLOW_HTTP_REGISTRY:-}" = 1 ] && http=--allow-http-registry
for img in "$@"; do
  for check in verify "verify-attestation --type cyclonedx"; do
    # Signed without a transparency log: checked against the key only.
    # shellcheck disable=SC2086
    docker run --rm --network host --user "$(id -u):$(id -g)" -e DOCKER_CONFIG=/docker -v "$dcfg:/docker:ro" \
      -v "$pub:/k/cosign.pub:ro" "$COSIGN" $check $http --key /k/cosign.pub --insecure-ignore-tlog=true "$img" >/dev/null 2>&1 \
      || { echo "$img: $check FAILED: do not run this image" >&2; exit 1; }
  done
  echo "verified: $img (signature and SBOM attestation)"
done
