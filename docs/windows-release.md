# Windows release qualification

Each version ships the same reviewed MSI and NSIS installers through three decisions. The existing Tauri updater key and the feed at `https://userwallet.getmetanet.com/manifest.json` remain compatible. Generic Windows clients receive NSIS. Clients that request the format-specific MSI or NSIS target receive that format.

1. Prepare the next version with `npm run release-version -- X.Y.Z`, commit it in a reviewed PR, and merge. The stage workflow on master prepares the four platform candidates. It installs, opens and removes each unsigned Windows installer on a clean hosted Windows runner. Mac candidates still require Developer ID and notarization, and Linux retains its AppImage, GPG signature and signed checksum. For an explicit restage, dispatch **Stage Peacock release candidate** on master. It skips versions that already have a release tag.
2. Record the source SHA, successful stage run ID, unsigned artifact ID and its **outer ZIP SHA-256** from the stage summary. A QA operator can use `scripts/release/candidate.py fetch windows-unsigned ...` against the successful run to open the files privately. Test both install and update from the currently distributed version, launch and exit, and the customer journeys affected by the change. Record which assets and outcomes were reviewed. Keep tester information and evidence in the team's private test record.
3. Dispatch **Sign QA-approved Peacock Windows installers** on master with that exact unsigned identity. The `windows-signing` reviewer approves only after inspecting stage provenance and the QA outcome. The workflow fetches the immutable candidate, checks both original hashes, signs exactly the two files, verifies Windows trust, timestamp, publisher and certificate-profile EKU, and repeats both installation smoke tests. Tauri then signs the resulting bytes. Independent minisign checks both updates before the workflow encrypts the final artifact. Record the signing run, signed artifact ID and outer ZIP SHA-256. If an attempt fails after reaching the signing service, reconcile its correlation ID and retain the failure before authorizing any new dispatch.
4. Verify the signed candidate on representative Windows installations, including an update of the preceding release with its existing key. Review the matching macOS and Linux candidates. Dispatch **Promote reviewed Peacock release** with the three unsigned and three signed identity fields. The `release-promotion` reviewer approves the exact final version. Promotion verifies both artifact chains, all updater signatures and six format/architecture routes. It compares the complete GitHub release inventory and SHA-256 values before publishing the release and switching Pages. A retry verifies already-uploaded bytes and resumes missing uploads. A differing existing asset stops promotion. The workflow reads back both public Pages JSON paths and GitHub’s latest release manifest, comparing their bytes to the reviewed manifest. If the branch-backed site has not updated, it requests a Pages build and polls for the change. Verify download links and the installed version after the switch.

## Configuration

Restrict `windows-signing` and `release-promotion` to master and configure required reviewers. Configure the Azure federated GitHub OIDC subject for the signing environment, with the Certificate Profile Signer role scoped to the approved public-trust profile. The signing job uses GitHub OIDC and the official Azure Artifact Signing action.

Set repository variable `RELEASE_CANDIDATE_AGE_RECIPIENT` to the QA public X25519 recipient. Configure the corresponding one-line `RELEASE_CANDIDATE_AGE_IDENTITY` as a secret in both protected environments. Keep a private QA operator copy under normal custody. Public Actions stores only the age-encrypted payloads for 30 days. The authenticated streaming verifier checks the GitHub run, artifact identity, outer digest, product, source, version, inner inventory and hashes before opening files. For a local QA retrieval from the exact staged checkout, set `GITHUB_SHA` to its commit, use ordinary authorized GitHub CLI authentication, supply `CANDIDATE_IDENTITY` privately, and install age first.

```sh
python3 scripts/release/candidate.py fetch windows-unsigned qa-unsigned \
  --run "$STAGE_RUN" --id "$UNSIGNED_ID" --digest "$UNSIGNED_DIGEST"
python3 scripts/release/candidate.py fetch windows-signed qa-signed \
  --run "$SIGNING_RUN" --id "$SIGNED_ID" --digest "$SIGNED_DIGEST" \
  --unsigned "$STAGE_RUN" "$UNSIGNED_ID" "$UNSIGNED_DIGEST"
```

In the `windows-signing` environment configure `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_ARTIFACT_SIGNING_ENDPOINT`, `AZURE_ARTIFACT_SIGNING_ACCOUNT`, `AZURE_ARTIFACT_SIGNING_PROFILE`, and `AZURE_ARTIFACT_SIGNING_PROFILE_EKU` as masked secrets. Supply the profile's unique durable EKU. Public Trust's shared EKU alone is insufficient. Continue using the existing Tauri, Apple and GPG signing credentials. Changing the Windows certificate provider does not require a Tauri public-key change.

Run the release contract checks with `python3 -B scripts/release/test_candidate.py` and `node --test scripts/release/test-profile.mjs` after the locked npm install and with age and minisign on PATH. The fixtures generate temporary test keys locally.

[Microsoft certificate profile identity and rotation](https://learn.microsoft.com/azure/artifact-signing/concept-certificate-management)
