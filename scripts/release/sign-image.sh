#!/bin/sh
# Release gate and signature for one pushed image (docs/RELEASE-SIGNING.md).
#
#   scripts/release/sign-image.sh IMAGE@sha256:DIGEST NAME OUT_DIR KEY_FILE
#
# 1. Writes a CycloneDX SBOM of the image (linux/amd64) to OUT_DIR/NAME.cdx.json.
# 2. Scans it with Grype; the full table goes to OUT_DIR/NAME.scan.txt. A
#    critical vulnerability that has a fix stops the release here, before the
#    image gets its version tags.
# 3. Signs the image by digest with the cosign key and attaches the SBOM as a
#    signed "cyclonedx" attestation. No transparency log or certificate
#    authority is used: customers verify against the published public key.
#
# COSIGN_PASSWORD must hold the key's password. The registry login is read
# from DOCKER_CONFIG (or ~/.docker). Every tool runs from an image pinned by
# digest.
set -eu

ref=$1 name=$2 out=$3 key=$4
case "$ref" in *@sha256:*) ;; *) echo "sign-image: $ref is not pinned by digest" >&2; exit 2 ;; esac
[ -n "${COSIGN_PASSWORD:-}" ] || { echo "sign-image: COSIGN_PASSWORD is not set" >&2; exit 2; }

SYFT=anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a
GRYPE=anchore/grype:v0.122.1@sha256:661583704a253c0448ed63998b5ea2cd9d5a76ee71eedc4aed439b8ce3e93a1c
COSIGN=ghcr.io/sigstore/cosign/cosign:v3.1.6@sha256:7d08ec40d6f6fd9ced81a498c367ee6d4dd90d73218f58a791f78661bdbef769

mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$key" "$work/cosign.key"
# An empty signing config: no Fulcio, Rekor or timestamp service.
printf '%s\n' '{"mediaType":"application/vnd.dev.sigstore.signingconfig.v0.2+json","rekorTlogConfig":{},"tsaConfig":{}}' > "$work/signing-config.json"
dcfg=${DOCKER_CONFIG:-$HOME/.docker}
# ALLOW_HTTP_REGISTRY=1 is for a local test registry only.
http=
syfthttp=false
[ "${ALLOW_HTTP_REGISTRY:-}" = 1 ] && http=--allow-http-registry && syfthttp=true
# The tools run as the caller, whose uid has no writable home or /tmp in
# those images: give them one (also keeps Grype's database between runs).
mkdir -p "$work/home/tmp"
run() {
  docker run --rm --network host --user "$(id -u):$(id -g)" -e DOCKER_CONFIG=/docker -v "$dcfg:/docker:ro" \
    -v "$work/home:/h" -e HOME=/h -e TMPDIR=/h/tmp \
    -e SYFT_REGISTRY_INSECURE_USE_HTTP=$syfthttp -v "$work:/k:ro" -v "$out:/o" -e COSIGN_PASSWORD "$@"
}

echo "== $name: SBOM"
run "$SYFT" -q --platform linux/amd64 "registry:$ref" -o "cyclonedx-json=/o/$name.cdx.json"

echo "== $name: vulnerability gate"
run "$GRYPE" -q "sbom:/o/$name.cdx.json" -o table > "$out/$name.scan.txt" 2>&1 || true
if ! run "$GRYPE" -q "sbom:/o/$name.cdx.json" --only-fixed --fail-on critical >/dev/null 2>&1; then
  echo "$name: a critical vulnerability with a fix; release stopped (see $name.scan.txt)" >&2
  grep -i critical "$out/$name.scan.txt" >&2 || true
  exit 1
fi

echo "== $name: sign and attest"
# shellcheck disable=SC2086
run "$COSIGN" sign $http --key /k/cosign.key --signing-config /k/signing-config.json -y "$ref" >/dev/null
# shellcheck disable=SC2086
run "$COSIGN" attest $http --key /k/cosign.key --signing-config /k/signing-config.json -y \
  --type cyclonedx --predicate "/o/$name.cdx.json" "$ref" >/dev/null
echo "$ref" >> "$out/images.txt"
echo "== $name: signed $ref"
