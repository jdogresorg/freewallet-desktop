# Signing harness

Proves that a FreeWallet or DogeWallet build signs transactions byte for byte the same as a reference build, and that a wallet created by the reference build unlocks in the new one.

The harness drives the real app. It adds `inject_js_start` and `inject_js_end` hooks to a copy of the `.app`, calls the wallet's own signing functions on frozen offline fixtures, and compares the signed hex. Message signatures use a random nonce, so they are checked for validity instead of bytes.

## Files

- `harness.mjs` runs one app and writes `results/<wallet>-<label>.json`.
- `compare.mjs` diffs two labels and exits non-zero on any difference.
- `lib/btc.mjs` parses transactions and verifies signatures without a network.
- `runner/` contains the two hooks added only to the harness-owned app copy.
- `fixtures/freewallet.json` holds the unsigned transactions and fake prevouts.

`fixtures/test-keys.json` (a throwaway mnemonic and WIFs with no funds) and the old-wallet profiles are not committed. Pass those local inputs explicitly with `--keys` and `--profile`.

## Run

```sh
node tests/signing-harness/harness.mjs --app <path to .app> --label before --wallet freewallet --keys <test-keys.json> --profile <old profile dir>
node tests/signing-harness/harness.mjs --app <path to new .app> --label after --wallet freewallet --keys <test-keys.json> --profile <old profile dir>
node tests/signing-harness/compare.mjs freewallet before after
```


