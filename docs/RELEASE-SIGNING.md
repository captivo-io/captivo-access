# Signed images and SBOMs

Every image a release publishes is scanned and signed before it gets its version tag:
`captivo-access-manager`, `-dataplane`, `-connector`, `-migrate`, `-updater`, `-guacd` and
`-kasm-browser` on `ghcr.io/captivo-io`. The connector archives on the GitHub release are
covered by a signed `SHA256SUMS`.

## What a release does (`.github/workflows/publish.yml`)
1. Builds each image and pushes it under a build tag only (`build-<commit>`).
2. Runs `scripts/release/sign-image.sh` on the pushed image, by digest. The script:
   - writes a CycloneDX SBOM of the image (linux/amd64) with Syft;
   - scans the SBOM with Grype, and stops the release on a critical vulnerability that
     has a fix;
   - signs the image with cosign and attaches the SBOM as a signed `cyclonedx`
     attestation.
3. Only then adds the version tag and `latest`. An image that fails the gate is never
   offered under a release tag.
4. The GitHub release receives:
   - `images.txt`: every image, by digest;
   - each SBOM (`*.cdx.json`) and its scan (`*.scan.txt`);
   - `cosign.pub`;
   - for the connector archives, `SHA256SUMS.sigstore.json`.

Tools run from images pinned by digest: Syft 1.57.2, Grype 0.122.1, cosign 3.1.6. No
transparency log or certificate authority is used. The repository is private, so signatures
are checked against the published key only (`--insecure-ignore-tlog=true`).

## The key
- **Public key:** [release-keys/cosign.pub](release-keys/cosign.pub). SHA-256 of the file:
  `743ffca29f107e69f26a50da494d69340a5cd571d1e62fc8aa11ec2df4932316`.
- **Private key:** encrypted with a password. It lives in three places:
  - the repository secrets `COSIGN_PRIVATE_KEY` and `COSIGN_PASSWORD`;
  - the owner's offline copy;
  - the host's encrypted off-site backup (`/root/captivo-image-signing/access`).

  The password is kept only by the owner.
- **Rotation:** generate a new pair (`cosign generate-key-pair`) and replace both secrets.
  Then commit the new `cosign.pub` and publish its digest in the customer docs. Images
  signed earlier keep verifying against the old key only.

## Verifying (customers and operators)
With Docker installed:

    scripts/release/verify-image.sh cosign.pub ghcr.io/captivo-io/captivo-access-manager:2.101.5

It checks the signature and the signed SBOM, and exits non-zero if either fails. With
cosign 3 installed directly:

    cosign verify --key cosign.pub --insecure-ignore-tlog=true ghcr.io/captivo-io/captivo-access-manager:2.101.5
    cosign verify-attestation --key cosign.pub --type cyclonedx --insecure-ignore-tlog=true ghcr.io/captivo-io/captivo-access-manager:2.101.5

Connector archives:

    cosign verify-blob --key cosign.pub --bundle SHA256SUMS.sigstore.json --insecure-ignore-tlog=true SHA256SUMS
    sha256sum -c SHA256SUMS --ignore-missing

Releases up to 2.101.4 were published before signing started and carry no signature.
