# Reproduce an enclave measurement

Rebuild the enclave image of an allowlist entry from its commit and check that you get the same PCR0, PCR1 and PCR2. We use the same procedure for our own independent rebuild on a different day or instance before an entry is listed. The build needs no keys or secrets. Do not put production keys or mainnet credentials on the build instance.

## What you need

- **The entry's build record**: `measurements/<commit>-<first 16 hex digits of PCR0>/measurement.json` in this folder.
- **The enclave source archive for that commit.** It is a `git archive` tar of the paths listed below, and its SHA-256 must equal `source_tar_sha256` in the build record. The enclave source is developed in a private repository; where the archive of each listed commit is published will be stated here before the first entry is listed. The list is empty now.
- **A build machine**: an x86_64 EC2 instance with Nitro Enclaves enabled, running Amazon Linux 2023, and a root shell. Any AWS account and region will do.
- **The pinned tools**: the nitro-cli and docker versions in `tools` of the build record, for example `dnf install aws-nitro-enclaves-cli-<version> docker-<version>`. The archive contains `scripts/enclave-build-tools.json`, which pins the nitro-cli package, the docker server version and the SHA-256 of the kernel and init blobs that nitro-cli adds to the image. PCR0 and PCR1 depend on those blobs, so the build script refuses to build when any of them differ.

The archive is made from these paths, in this order:

```sh
git archive --format=tar <commit> \
  packages/enclave/Dockerfile packages/enclave/image packages/enclave/native \
  packages/enclave/package.json packages/enclave/tsconfig.json packages/enclave/src \
  packages/enclave-host/package.json packages/enclave-host/tsconfig.json packages/enclave-host/src \
  packages/enclave-rules/package.json packages/enclave-rules/tsconfig.json packages/enclave-rules/src \
  packages/shared/package.json packages/shared/src \
  scripts/enclave-build.sh scripts/enclave-build-tools.json scripts/enclave-run-check.sh scripts/enclave-run-flow.sh > src.tar
```

The same commit, paths and git version give the same tar bytes.

## Steps

1. Check the archive. Both values must match the build record.

   ```sh
   sha256sum src.tar               # = source_tar_sha256
   git get-tar-commit-id < src.tar # = commit
   ```

2. Take the build scripts from the same archive and build. `ELYSIA_ENCLAVE_FULL_CLEAN=1` removes **all unused Docker images and the build cache on this machine** (containers, networks and volumes are kept) and pulls the base images again by digest, so use a machine set aside for this.

   ```sh
   mkdir src && tar -xf src.tar -C src scripts
   ELYSIA_ENCLAVE_FULL_CLEAN=1 bash src/scripts/enclave-build.sh src.tar out
   ```

   - The script reads the commit from the tar header, unpacks the tar into a new temporary folder and builds only from it, with `docker build --no-cache` and then `nitro-cli build-enclave`.
   - If the tools differ from the pinned values it stops with exit code 3 and prints what differs. Install the pinned versions; do not compare values from a build with other tools.
   - The result folder has `measurement.json`, `source.sha256`, `nitro-build.json` and `enclave.eif`.

3. Compare with the build record. These must be equal:

   ```sh
   jq -S '{commit, pcr0, pcr1, pcr2}' out/measurement.json
   jq -S '{commit, pcr0, pcr1, pcr2}' measurement.json
   cat out/source.sha256           # = source_tar_sha256
   jq -S .tools out/measurement.json
   jq -S .tools measurement.json
   ```

   `eif_sha384` and `built_at` may differ: the EIF metadata contains the build time, which is not part of the PCRs.

4. Check that the same PCR0, PCR1 and PCR2 are one entry of [`allowlist.json`](allowlist.json), with `build` equal to `real`.

## If the values differ

Do not trust the entry. Report it as described in [SECURITY.md](../SECURITY.md#reporting-a-vulnerability), with your `out/measurement.json`, `out/source.sha256` and the output of `nitro-cli --version` and `docker version`.
