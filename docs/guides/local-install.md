# Install Yosh locally

For Windows, see [Install on Windows](#install-on-windows). On a Mac, use the installer below to connect a local host. The developer preview targets Apple Silicon macOS. The package includes its runtime and can manage its own backend.

Mainnet requires an existing RC5-compatible Yosh Mainnet profile, wallet in Keychain, ledger and spending configuration. A fresh installation can use isolated Devnet. Full first-time Mainnet onboarding remains open. See the [macOS App guide](native-app-getting-started.md) for the existing App workflow.

## Install a verified preview package

On Apple Silicon macOS, run the website installer in Terminal.

```sh
sh -o pipefail -c 'nscurl https://2049-web.vercel.app/mac.gz | gunzip | sh'
```

It downloads the preview ZIP, verifies its SHA-256 and keeps the extracted marketplace in the Yosh Preview folder under your macOS Application Support directory. Then it opens the host menu.

Alternatively, download the Mac installer ZIP from the [website download section](https://2049-web.vercel.app/#get-started), verify its checksum, extract it, and open `Install.command`. The ZIP includes the same installer and the original release payload. Once installed, the CLI works after you remove the downloaded folder.

Open a new terminal and run `yosh --version`. A fresh website install reports `0.2.20`. To install without opening the interactive host menu, use `sh -s -- --install-only` for the final `sh` inside the quotes. Run `yosh install-agents --host codex` afterwards to connect Codex.

If Codex already uses a Yosh plugin and your terminal cannot find `yosh`, you can bind the CLI to that exact installed version. Replace the quoted path below with the directory of the version in use.

```sh
sh -o pipefail -c 'nscurl https://2049-web.vercel.app/mac.gz | gunzip | sh -s -- --link-plugin "/absolute/path/to/installed/yosh-local-dev/version"'
```

In the interactive host menu, enter the numbers beside the installed hosts you want to connect and type `done`. Choosing Dot shows the [ChatGPT tunnel setup](host-plugins.md#dot-in-chatgpt). For the full Codex plugin UI and skills, follow the [Codex guide](host-plugins.md#codex).

Open a fresh host session and ask it to show your Yosh statement. The first read from a newly registered agent can ask for native confirmation on your Mac. Spending permission is granted separately for an agent and API.

### Start in Devnet on a fresh Mac

The registered first-use tools open the existing Mainnet account. On a fresh Mac, open the independent Devnet setup from a new terminal.

```sh
yosh settings
```

Open the local setup URL returned by Yosh. Choose Devnet and follow the wallet setup flow. The Devnet wallet, permissions and ledger are isolated from Mainnet.

### Upgrade a preview

For an upgrade, follow the [runtime handoff instructions](../architecture/mainnet-standalone-runtime-20261113.md). The service verifies the installed runtime, waits for active operations to finish and checks ownership before switching. The package and any host entries that pin its runtime must stay in sync.

## Install on Windows

Open Windows PowerShell 5.1 or PowerShell 7 on an x64 or ARM64 PC and run:

```powershell
irm https://2049-web.vercel.app/win.ps1 | iex
```

Alternatively, download the ZIP from the [Windows download section](https://2049-web.vercel.app/#windows), choose **Extract All**, and open `Install-Windows.cmd`. Both installers include Node.js, install the official Codex CLI if needed, and register the Yosh MCP server under `yosh_portable`.

Open a new terminal and run `yosh --version`. The current Windows runtime reports `0.2.23-portable.1`. Start a new Codex chat and ask “Use Yosh to show my Devnet spending status and recent purchases.” A new local account has an empty statement. The Windows preview supports local Devnet reads. To initialize an optional Devnet wallet, run `yosh wallet init-devnet`, then `yosh wallet status`.

The three Windows MCP tools read this local account's spending status, list its purchases, and retrieve a saved result (`get_spending_status`, `list_account_purchases`, and `read_account_result`).

### Install the portable Devnet runtime with npm

If Node.js 24.5 or later, npm and Codex are already installed, run:

```sh
npx --yes https://2049-web.vercel.app/downloads/yosh.tgz
```

This installs the portable Devnet CLI and registers `yosh_portable` in Codex on Windows or Mac. It uses the local Node.js installation. On Mac, choose the Mac installer above for the full Apple Silicon preview.

### Reproduce the Windows installer

For development, install the repository's locked npm dependencies, then run `node scripts/build-portable-installer.mjs`, `python3 scripts/build-portable-windows.py`, and `python3 scripts/render-yosh-windows-bootstrap.py`. This builds the MCP runtime from the current checkout. Output is under `build.noindex/portable-installer`.

The December installer revision changed the installation scripts around the already published `0.2.23-portable.1` runtime. That original bundle was built in a worktree with pending Grant changes in shared ledger and approval modules. This installation PR carries the portable runtime sources and its three read-only tools. For the **exact published Windows ZIP and PowerShell script**, pass the original runtime tarball to the packager:

```sh
curl -fLO https://2049-web.vercel.app/downloads/yosh-portable-installer-0.2.23-portable.1.tgz
python3 scripts/build-portable-windows.py --released-runtime-tgz yosh-portable-installer-0.2.23-portable.1.tgz --output-dir build.noindex/published-windows
python3 scripts/render-yosh-windows-bootstrap.py --output-dir build.noindex/published-windows
```

The packager verifies the tarball and official Windows Node archives against pinned SHA-256 values. The SHA-256 of `yosh-0.2.23-portable.1-windows-installer.3.zip` is `cb4db7e338cae633f263e4570c86ba3a5f9b90cf66a0a9d375e5c76301781da4`. Revision 3 lets a fresh PowerShell 7 installation download and verify Codex using the system's Windows PowerShell modules. To reproduce the earlier revision 2 ZIP, run the same commands from commit `45690ac5f130a65b8e388fab5713e0c1288c2c28`.

## Build from source

Building requires Apple Silicon macOS, Node.js 24.5+, npm, Python 3.9+, Rust/Cargo and Xcode build tools. Use the pinned [dependency build procedure](../architecture/codex-plugin-dev.md#reproducible-build) and a verified [MPP protocol artifact](../architecture/mpp-solana-charge.md).

From the repository root, run:

```sh
python3 -B scripts/build-standalone-dependencies.py verify \
  --output build.noindex/standalone-dependencies
python3 -B scripts/build-standalone-dev.py \
  --dependencies build.noindex/standalone-dependencies \
  --local-authorization --mainnet-mpp --mpp-artifact /path/to/verified-mpp-artifact \
  --output build.noindex/plugin-runtime
python3 -B scripts/package-standalone-plugin.py \
  --runtime-package build.noindex/plugin-runtime \
  --output build.noindex/plugin-package
```

The verify command checks previously built dependencies. The packager writes a local marketplace directory, ZIP and checksum evidence in `build.noindex/plugin-package/`. Installation and Mainnet configuration are separate steps after the build.

[Back to Yosh](../../README.md)
