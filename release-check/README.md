# FreeWallet Classic release check

Run the quick release check against a finished macOS build:

```sh
npm run release-check -- --app /absolute/path/FreeWallet-Classic.app
```

Add `--previous`, `--signing-keys`, and `--old-wallet-profile` to compare signing with the previous release. Add `--assets /absolute/path/to/release-assets` to verify both Mac DMGs (`FreeWallet-Classic.osx64.dmg`, a universal app, and `FreeWallet-Classic.osxarm64.dmg`, an Apple Silicon app), each for signature, notarization, mounted layout and app architecture, plus checksums and version agreement. A missing or extra DMG fails.

The quick check runs the repository unit tests, the optional offline signing harness, every main page and Actions and Address menu entry, watch-only unsigned composition for every transaction form a watch-only address can compose (Send and Multi Send are refused for watch-only addresses by design, so quick mode checks that refusal and full mode composes them on testnet4), release artifact checks when supplied, the production dependency audit, the NW.js release comparison, and the Dependabot query. It writes one report to `tmp/release-check/<UTC timestamp>/REPORT.md` and exits non-zero when any check fails.

Run the full check with local mode 0600 secret files:

```sh
npm run release-check -- --app /absolute/path/FreeWallet-Classic.app --full \
  --testnet-secret /absolute/path/wallet-passphrase.secret \
  --testnet-password /absolute/path/wallet-password.secret
```

Full mode restores the wallet and switches networks through the UI, signs and broadcasts the configured BTC send, token send, MPMA send, issuance, and broadcast on Bitcoin testnet4, enforces the configured spend cap, waits for confirmations, and asks the Counterparty testnet API to confirm validity. Secret contents stay in process and are never written to the report.

Full mode also checks that the Balances page and the Send form show the source address's testnet4 BTC balance. It spends only from `testnet.sourceAddress` (required, never an index guess), verifies on mempool.space that every input came from it, and asks the Classic testnet4 explorer (`testnet.counterpartyTxApi`) whether each Counterparty transaction is valid. A server refusal listed in `testnet.serverRefusals` is reported as SKIP when nothing was broadcast, and a compose error listed in `compose.serverDefects` (a server bug that rejects every well-formed request) is reported as SKIP labelled "server defect".

Edit `release-check/config.json` before a live run when the watch-only or testnet wallet data changes. The watch address must hold BTC and own `ownedToken`, or most compose checks report SKIP. The app is driven over `--remote-debugging-pipe`, because the shipped NW.js flavor ignores `--remote-debugging-port`. Server refusals caused only by the watch-only address's balances, ownership, or UTXOs are reported as SKIP; application errors and malformed requests are FAIL.

This check does not cover Windows UI, Linux launch, hardware wallets, or mainnet signing and broadcasting. Mainnet coverage stops after the API composes an unsigned transaction.
