# Release builds

Every command takes absolute paths. The scripts refuse to reuse an output directory, so give each release a fresh one.

1. Build every NW.js target. Runtime archives are checked against the published SHASUMS256.txt. Each platform's stock FFmpeg library is replaced with the matching nwjs-ffmpeg-prebuilt build, pinned by SHA-256 in `FFMPEG_PREBUILT`, so AAC audio and H.264 video play in token media. A new NW.js version needs its prebuilt hashes added there first.

   ```sh
   node release/build.mjs --app-dir <repo> --out <build dir> --nw 0.121.0 --platforms osx-arm64,osx-x64,win-x64,win-ia32,linux-x64
   ```

2. Merge the two macOS builds into one universal app, so every Mac runs it natively:

   ```sh
   node release/make-universal.mjs <build dir>/<Name>/osx-arm64/<Name>.app <build dir>/<Name>/osx-x64/<Name>.app <build dir>/<Name>/osx-universal/<Name>.app
   ```

3. Sign, notarize and staple the app, then the DMG. The env file names a notarytool keychain profile (`NOTARY_PROFILE=...`) or an App Store Connect key. The DMG keeps the historical name `<Name>.osx64.dmg`, which older update prompts link to. `release/make-dmg.sh` builds it with `misc/mac-installer-bg.png` as the window background, the app and an Applications link placed either side of the arrow, and the volume named `<Name> <version>`.

   ```sh
   release/mac-sign-notarize.sh <universal .app> <assets dir>/<Name>.osx64.dmg <Developer ID SHA-1> --notarize <env file>
   ```

4. Compile the Windows installers with Inno Setup 6 on Windows, from a local copy of each build folder (compiling over a network share is very slow):

   ```bat
   ISCC.exe /DAppVersion=<version> /DArch=x64 /DBuildDir=C:\build\win-x64 /OC:\out misc\FreeWallet-Classic.iss
   ISCC.exe /DAppVersion=<version> /DArch=ia32 /DBuildDir=C:\build\win-ia32 /OC:\out misc\FreeWallet-Classic.iss
   ```

   DogeWallet uses `release/DogeWallet.iss`. The x64 installer also installs on Windows on ARM.

5. Copy `<build dir>/<Name>/linux-x64/<Name>.linux64.tgz` into the assets directory, then write the checksums:

   ```sh
   release/checksums.sh <assets dir>
   ```
