# Enclave measurements

This folder is the public record of the AWS Nitro Enclave builds that this vault may seal a delegated trading key to.

| File | Contents |
|---|---|
| [`allowlist.json`](allowlist.json) | The measurement allowlist **built into the vault**. The vault seals a trading key only to an enclave whose attestation document shows PCR0, PCR1 and PCR2 exactly equal to one entry here. The vault checks the attestation signature and the AWS Nitro certificate chain before it compares the PCRs. |
| `measurements/<commit>-<first 16 hex digits of PCR0>/measurement.json` | One build record per entry: source commit, build type, PCR0/1/2, SHA-256 of the source archive (`source_tar_sha256`), EIF SHA-384, build time, and tool versions (nitro-cli, docker, base images pinned by digest). |
| [`REPRODUCE.md`](REPRODUCE.md) | How to rebuild an entry from its commit and compare the values yourself. |

## Current state

The list is empty (version 1). No real-mode enclave build has been listed yet, so the vault seals to no enclave.

## Rules for the list

- **Real builds only.** Test-mode builds use a public test price oracle and are never listed. The list format rejects any other build type, all-zero PCRs (debug mode), and the PCR0 of test builds we have measured.
- **Exact match only.** PCR0, PCR1 and PCR2 must all be equal to one entry. No case or whitespace normalization.
- **Every entry has a build record** in `measurements/`. The export that produces this repository refuses to run if an entry has no record, if a record does not match its entry, or if a record has no entry.
- **An entry is added only after an independent rebuild.** The same commit is built again on a different day or on a different instance with the procedure in [REPRODUCE.md](REPRODUCE.md), and the PCRs must be the same. The first real entry is added in a separate change that two people compare.

## Change history

- `changes` in `allowlist.json` has one public line per list version, from version 1 to the current `version`. The version goes up by one on every change.
- The git history of this folder records every change to the list and the build records.
- When the list changes, a new vault version is released. The vault shows the new list and its change history and asks you to approve it with your fingerprint or Face ID before it seals to any of its measurements. A list with a lower version than the highest one you approved is refused.

## Check the list in the deployed vault

From the first vault version that contains this folder, the vault build writes the list it bundled to `enclave-allowlist.json` next to the app files (an older deployed version has no such file), with the same bytes as `allowlist.json` here. The export check compares the two and stops if they differ. The file is also listed in `release.json`, so the usual deployed-file check in the [main README](../README.md#verify-that-the-deployed-vault-matches-this-source) covers it.

```sh
curl -s https://elysia-aid.github.io/enclave-allowlist.json | shasum -a 256
shasum -a 256 enclave/allowlist.json
```

The two hashes must be equal.

## Report a mismatch

If a rebuild gives different PCRs, or the deployed list differs from this folder, report it as described in [SECURITY.md](../SECURITY.md#reporting-a-vulnerability).
