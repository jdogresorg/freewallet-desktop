; FreeWallet Classic Inno Setup definition for non-interactive release builds

#ifndef AppVersion
  #error AppVersion must be supplied with /DAppVersion=...
#endif
#ifndef Arch
  #error Arch must be supplied with /DArch=x64 or /DArch=ia32
#endif
#ifndef BuildDir
  #error BuildDir must point to the complete Windows build folder
#endif

#if Arch == "x64"
  #define ArchLabel "win64"
#elif Arch == "ia32"
  #define ArchLabel "win32"
#else
  #error Unsupported Arch value
#endif

[Setup]
AppName=FreeWallet Classic
AppVersion={#AppVersion}
DefaultDirName={pf}\FreeWallet Classic
DefaultGroupName=FreeWallet
UninstallDisplayIcon={app}\FreeWallet-Classic.exe
Compression=lzma2
SolidCompression=yes
OutputBaseFilename=FreeWallet-Classic.{#ArchLabel}
#if Arch == "x64"
; Windows 11 on ARM runs the x64 build under emulation
ArchitecturesAllowed=x64 arm64
ArchitecturesInstallIn64BitMode=x64 arm64
#endif
MinVersion=10.0

[Registry]
Root: HKCR; Subkey: "bitcoin"; ValueType: "string"; ValueData: "URL:bitcoin Protocol"; Flags: uninsdeletekey
Root: HKCR; Subkey: "bitcoin"; ValueType: "string"; ValueName: "URL Protocol"; ValueData: ""
Root: HKCR; Subkey: "bitcoin\DefaultIcon"; ValueType: "string"; ValueData: "{app}\FreeWallet-Classic.exe,0"
Root: HKCR; Subkey: "bitcoin\shell\open\command"; ValueType: "string"; ValueData: """{app}\FreeWallet-Classic.exe"" ""%1"""
Root: HKCR; Subkey: "counterparty"; ValueType: "string"; ValueData: "URL:counterparty Protocol"; Flags: uninsdeletekey
Root: HKCR; Subkey: "counterparty"; ValueType: "string"; ValueName: "URL Protocol"; ValueData: ""
Root: HKCR; Subkey: "counterparty\DefaultIcon"; ValueType: "string"; ValueData: "{app}\FreeWallet-Classic.exe,0"
Root: HKCR; Subkey: "counterparty\shell\open\command"; ValueType: "string"; ValueData: """{app}\FreeWallet-Classic.exe"" ""%1"""
Root: HKCR; Subkey: "freewallet"; ValueType: "string"; ValueData: "URL:freewallet Protocol"; Flags: uninsdeletekey
Root: HKCR; Subkey: "freewallet"; ValueType: "string"; ValueName: "URL Protocol"; ValueData: ""
Root: HKCR; Subkey: "freewallet\DefaultIcon"; ValueType: "string"; ValueData: "{app}\FreeWallet-Classic.exe,0"
Root: HKCR; Subkey: "freewallet\shell\open\command"; ValueType: "string"; ValueData: """{app}\FreeWallet-Classic.exe"" ""%1"""

[Messages]
WelcomeLabel1=Welcome to [name] Setup Wizard
WelcomeLabel2=This will install [name] on your computer.%n%nIt is recommended that you close all other applications before continuing.

[Files]
Source: "{#BuildDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\FreeWallet Classic"; Filename: "{app}\FreeWallet-Classic.exe"
Name: "{commondesktop}\FreeWallet Classic"; Filename: "{app}\FreeWallet-Classic.exe"
