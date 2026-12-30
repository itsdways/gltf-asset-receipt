# Verification — December 30, 2026

Mac Apple Silicon, Node.js 22.22.0. Installed exact pinned official validator 2.0.0-dev.3.10 from npm with scripts disabled and no audit/funding calls. The npm lock file records the official package integrity and license.

**11/11 tests passed.** Real, original synthetic GLB triangle/animation fixtures, not mocks of validator results. Process-level cases launched the actual CLI.

| Case | Verified result |
|---|---|
| Valid GLB and required Drift clip | CLI check 0, receipt zero errors, validator version pinned; CLI fresh verify 0 |
| Invalid GLB (nonexistent default scene) | Official validator 1 error, CLI check 1 with complete fail receipt; fresh evaluation agrees |
| Invalid GLB, receipt destination is directory | CLI 2, no success stdout, no leaked temporary file |
| Valid GLB, missing receipt parent directory | CLI 2 |
| Missing asset file | CLI 2 and no receipt |
| Existing receipt and symlink | Creation rejected; old output unchanged; changed asset fails verify |
| Missing/duplicate required clip | Independent policy violation, fail |
| External buffer referenced | Denied by policy, fail even when a local target exists |
| Tampered result / wrong verification policy | Fresh verification rejects |
| Two simultaneous writes to same receipt | Exactly one publisher; resulting receipt verifies and no temp leak |
| Warning-only fixture | Default pass; strict-warnings policy fails |

Native upstream CLI issue #260 remained open and fix PR #261 remained open/unmerged when independently checked through GitHub's public API. We did not execute the affected Linux binary or claim to repair it. Our tests exercise the alternative direct JavaScript path and output collision contract.

Not verified: Windows, Linux, power-loss durability, read-only mounts/full physical disk, malicious/shared writable directories, independently round-tripped rendering, animation motion fidelity or unsupported extension semantics. The destination-directory reproduction and missing-parent paths exercise output-write failure without modifying disk permissions or filling the disk.
