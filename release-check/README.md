# Release check

Run the quick check against a finished macOS build:

```sh
npm run release-check -- --app /absolute/path/FreeWallet.app --previous /absolute/path/previous/FreeWallet.app --assets /absolute/path/assets
```

Quick mode runs the repository unit tests, compares the existing signing harness against the previous app, sweeps every main navigation page and Actions and Address menu entry, composes every supported unsigned transaction, validates macOS release files (both `FreeWallet.osx64.dmg`, a universal app, and `FreeWallet.osxarm64.dmg`, an Apple Silicon app: signature, notarization, mounted layout, app architecture, checksums), and checks production libraries, NW.js, and Dependabot alerts. It uses a fresh app copy and profile, records the started pid, blocks all signing and broadcast activity during the watch-only stages, and writes `tmp/release-check/<UTC timestamp>/REPORT.md`.

Full mode adds live Bitcoin testnet4 signing, broadcast, confirmation, and Counterparty validity checks:

```sh
npm run release-check -- --app /absolute/path/FreeWallet.app --previous /absolute/path/previous/FreeWallet.app --assets /absolute/path/assets --full --testnet-secret /absolute/path/passphrase.secret --testnet-password /absolute/path/password.secret
```

Both secret files must have mode `0600`. Secrets are read only inside the app driver, are never placed on a command line, and are never written to the report. Amounts, fee rate, exact fee, spend cap, watch-only address, and compose fixtures are in `release-check/config.json`.

The testnet rows run in priority order: multi send from Taproot, Taproot BTC send, token send, issuance, Taproot envelope broadcast, multi send from legacy and Segwit, then a standard broadcast and a legacy BTC send. Each row spends only from `testnet.sources` (legacy, Segwit, Taproot), and a source in `testnet.forbiddenSources` is refused. A row whose source holds less than its amount plus `testnet.reserveSats` reads SKIP (not run for lack of funds). A row is refused if the form's fee is under `testnet.minFeeRate` sat/vB.

To rehearse the testnet rows without broadcasting, run the driver directly; it signs every row and blocks each broadcast:

```sh
node release-check/app-check.mjs --app /absolute/path/FreeWallet.app --config release-check/config.json --output /absolute/path/rehearse.json --work-dir /absolute/path/rehearse-work --testnet --rehearse --testnet-secret /absolute/path/passphrase.secret --testnet-password /absolute/path/password.secret
```

The owner-only forms (description, supply, lock, transfer, dividend) compose from `issuer.address`, a public watch-only address that owns `issuer.asset`. The app is driven over `--remote-debugging-pipe`, because the shipped NW.js flavor ignores `--remote-debugging-port`. A load the server answers with HTTP 429 is not counted as an app error; the check it affects reads SKIP (not verified), never PASS.

The check does not cover the Windows UI, Linux launch, hardware wallets, or mainnet activity beyond unsigned composition.
