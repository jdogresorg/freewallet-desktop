# Signing harness

Proves that a FreeWallet or DogeWallet build signs transactions byte for byte the same as a reference build, and that a wallet created by the reference build unlocks in the new one.

The harness drives the real app. It adds `inject_js_start` and `inject_js_end` hooks to a copy of the `.app`, calls the wallet's own signing functions on frozen offline fixtures, and compares the signed hex. Message signatures use a random nonce, so they are checked for validity instead of bytes.

## Files

- `harness.mjs` runs one app and writes `results/<wallet>-<label>.json`.
- `compare.mjs` diffs two labels and exits non-zero on any difference.
- `make-fixtures.mjs` builds the offline fixtures.
- `fixtures/freewallet.json` and `fixtures/dogewallet.json` hold the unsigned transactions and fake prevouts.

`fixtures/test-keys.json` (a throwaway mnemonic and WIFs with no funds) and the old-wallet profiles are not committed. Regenerate them with `make-fixtures.mjs` and a reference build before running.

The release checker uses `--output-dir`, `--fixture-dir`, `--work-dir`, and `--result-dir` to generate throwaway material and all harness output inside its timestamped report directory. It removes quarantine and ad hoc signs only the harness-owned app copies after adding the inject hooks.

## Run

```sh
node tests/signing-harness/harness.mjs --app <path to .app> --label before --wallet freewallet
node tests/signing-harness/harness.mjs --app <path to new .app> --label after --wallet freewallet --profile <old profile dir>
node tests/signing-harness/compare.mjs freewallet before after
```

## Result for 2.1.0 and 0.10.0

Against the published 2.0.4 and 0.9.34 builds, every deterministic case was byte-identical on the arm64 and universal builds, and old wallets unlocked with the same addresses (`baseline-manifest.json` records the reference builds).
