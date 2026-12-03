#!/bin/sh
# Standalone website download. The release installer is embedded verbatim below.
set -eu
umask 077
fail() { printf 'Yosh installer: %s\n' "$*" >&2; exit 1; }
# A streamed copy must parse completely before making any changes.
install_yosh() {
stage="$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/yosh-mac.XXXXXXXX")"
trap '/bin/rm -rf -- "$stage"' EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
/bin/cat > "$stage/install-yosh.sh" <<'YOSH_RELEASE_INSTALLER'
#!/bin/sh
# Download and install the pinned Yosh standalone preview for Apple Silicon.
set -eu
umask 077

version=0.2.20
release="v${version}-preview"
asset=yosh-local-dev.zip
marketplace_name=yosh-standalone-marketplace
archive=
checksum=
install_only=false

usage() {
  printf '%s\n' 'Usage: sh install-yosh.sh [--install-only] [--archive ZIP --sha256-file FILE]' \
    'Downloads the pinned Yosh preview, verifies its SHA-256, and opens the host selection menu.' \
    'Use --install-only to keep the verified package for manual setup.'
}

fail() {
  printf 'Yosh installer: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --archive)
      [ "$#" -ge 2 ] && [ -n "$2" ] && [ -z "$archive" ] || fail 'Provide one local ZIP path.'
      archive=$2
      shift
      ;;
    --sha256-file)
      [ "$#" -ge 2 ] && [ -n "$2" ] && [ -z "$checksum" ] || fail 'Provide one SHA-256 file path.'
      checksum=$2
      shift
      ;;
    --install-only) install_only=true ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; fail "Unknown option: $1" ;;
  esac
  shift
done

if [ -n "$archive" ] || [ -n "$checksum" ]; then
  [ -n "$archive" ] && [ -f "$archive" ] && [ -n "$checksum" ] && [ -f "$checksum" ] ||
    fail 'Offline installation requires a local ZIP and its SHA-256 file.'
fi

[ "$(/usr/bin/uname -s)" = Darwin ] && [ "$(/usr/bin/uname -m)" = arm64 ] ||
  fail 'This preview requires an Apple Silicon Mac.'
home="$(CDPATH= cd -- "${HOME:?HOME is required}" && pwd -P)"
support="$home/Library/Application Support"
root="$support/Yosh Preview"
destination="$root/$release"
marketplace="$destination/$marketplace_name"
[ ! -L "$home/Library" ] && [ ! -L "$support" ] || fail 'Application Support must be a local directory.'
/bin/mkdir -p "$support"
if [ ! -d "$root" ]; then
  /bin/mkdir -m 700 "$root" 2>/dev/null || [ -d "$root" ] || fail 'Cannot create the preview directory.'
fi

private_directory() {
  [ -d "$1" ] && [ ! -L "$1" ] &&
    [ "$(/usr/bin/stat -f '%u %Lp' "$1")" = "$(/usr/bin/id -u) 700" ]
}

private_directory "$root" || fail 'The preview directory must be owned by you and private (mode 700).'
lock="$root/.install.lock"
[ ! -L "$lock" ] && { [ ! -e "$lock" ] || [ -f "$lock" ]; } || fail 'Invalid preview installation lock.'
exec 9>>"$lock"
/usr/bin/lockf -s -t 30 9 || fail 'Another Yosh installation is running. Try again when it finishes.'

stage="$(/usr/bin/mktemp -d "$root/.stage.XXXXXXXX")"
cleanup() { /bin/rm -rf -- "$stage"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

if [ -n "$archive" ]; then
  /bin/cat < "$archive" > "$stage/$asset"
  /bin/cat < "$checksum" > "$stage/$asset.sha256"
else
  source="https://github.com/Niri7981/Yosh/releases/download/$release"
  for file in "$asset.sha256" "$asset"; do
    /usr/bin/curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 15 --max-time 600 --retry 2 -fsSL \
      "$source/$file" -o "$stage/$file" ||
      fail "Cannot download $release. If the preview is still private, use its ZIP and checksum with --archive and --sha256-file."
  done
fi

expected="$(LC_ALL=C /usr/bin/awk 'NR == 1 && length($1) == 64 && $1 ~ /^[a-fA-F0-9]+$/ {print tolower($1)}' "$stage/$asset.sha256")"
[ -n "$expected" ] || fail 'The SHA-256 file has no valid digest.'
actual="$(/usr/bin/shasum -a 256 < "$stage/$asset" | /usr/bin/awk '{print $1}')"
[ "$actual" = "$expected" ] || fail 'The ZIP checksum does not match.'

contains_expected_package() {
  catalog="$1/.agents/plugins/marketplace.json"
  plugin="$1/plugins/yosh-local-dev"
  [ -x "$1/Install.command" ] && [ -x "$1/Connect-Dot.command" ] &&
    [ -f "$catalog" ] && [ -x "$plugin/yosh-dev" ] && [ -x "$plugin/runtime/node" ] &&
    [ -f "$plugin/runtime/manifest.json" ] &&
    [ "$(/usr/bin/plutil -extract version raw -o - "$plugin/.codex-plugin/plugin.json" 2>/dev/null)" = "$version" ]
}

if [ -e "$destination" ] || [ -L "$destination" ]; then
  private_directory "$destination" && [ ! -L "$marketplace" ] &&
    [ -f "$destination/.archive.sha256" ] && [ ! -L "$destination/.archive.sha256" ] &&
    [ "$(/bin/cat < "$destination/.archive.sha256")" = "$expected" ] &&
    contains_expected_package "$marketplace" ||
    fail "The existing preview at $destination differs from this ZIP. Move it aside before reinstalling."
else
  # The packager emits only regular files beneath one known archive root.
  # Reject unsafe paths, duplicate names, links, and special modes before extracting.
  LC_ALL=C /usr/bin/unzip -Z -l "$stage/$asset" > "$stage/entries" ||
    fail 'Cannot inspect the installed ZIP format.'
  LC_ALL=C /usr/bin/awk '
    /^Zip file size: .*number of entries: [0-9]+$/ {entries = $NF + 0; next}
    NR > 2 && $1 ~ /^[^0-9]/ {
      name = $NF
      if (NF != 10 || $1 !~ /^-[-r][-w][-x][-r][-w][-x][-r][-w][-x]$/ ||
          $3 != "unx" || name !~ /^yosh-standalone-marketplace\/[a-zA-Z0-9._\/-]+$/ ||
          name ~ /(^|\/)\.{1,2}(\/|$)|\/\/|\/$/ || seen[name]++) exit 1
      ++count
    }
    END {if (count < 1 || count != entries) exit 1}
  ' "$stage/entries" || fail 'The preview ZIP has unsafe or unexpected archive entries.'
  /bin/mkdir -m 700 "$stage/verified"
  /usr/bin/unzip -q "$stage/$asset" -d "$stage/verified" || fail 'Cannot extract the preview ZIP.'
  contains_expected_package "$stage/verified/$marketplace_name" || fail "The ZIP does not contain Yosh $version."
  printf '%s\n' "$expected" > "$stage/verified/.archive.sha256"
  /bin/mv -- "$stage/verified" "$destination"
fi

printf 'Verified Yosh %s at\n%s\n' "$version" "$marketplace"
cleanup
trap - EXIT
exec 9>&-
if [ "$install_only" = false ]; then
  exec "$marketplace/Install.command" --interactive
fi
YOSH_RELEASE_INSTALLER

expected=0324deebcf3c4e578d5d4a2fe8f97c0c67a342edfbb4f0534ecad1967cc67198
actual="$(/usr/bin/shasum -a 256 < "$stage/install-yosh.sh" | /usr/bin/awk '{print $1}')"
[ "$actual" = "$expected" ] || fail 'The release installer failed verification.'

link_plugin=
if [ "${1:-}" = --link-plugin ]; then
  [ "$#" -eq 2 ] && [ -n "$2" ] || fail 'Usage: sh mac.sh --link-plugin ABSOLUTE_INSTALLED_PLUGIN_DIRECTORY'
  link_plugin=$2
fi
for arg do
  case "$arg" in -h|--help)
    /bin/sh "$stage/install-yosh.sh" --help
    printf '%s\n' 'Use --link-plugin ABSOLUTE_INSTALLED_PLUGIN_DIRECTORY to add an existing Yosh Codex plugin to your terminal.'
    return ;;
  esac
done
home="$(CDPATH= cd -- "${HOME:?HOME is required}" && pwd -P)"
bin="$home/.local/bin"
cli="$bin/yosh"
binding="$bin/.yosh-codex-plugin"
package_root="$home/Library/Application Support/Yosh Preview/v0.2.20-preview/yosh-standalone-marketplace"
[ ! -L "$home/.local" ] && [ ! -L "$bin" ] || fail 'The user CLI directory is a symbolic link.'
/bin/cat > "$stage/release-command" <<'YOSH_COMMAND'
#!/bin/sh
set -eu
plugin="$HOME/Library/Application Support/Yosh Preview/v0.2.20-preview/yosh-standalone-marketplace/plugins/yosh-local-dev"
if [ "$#" = 1 ] && { [ "$1" = --version ] || [ "$1" = -v ]; }; then
  exec /usr/bin/plutil -extract version raw -o - "$plugin/.codex-plugin/plugin.json"
fi
exec "$plugin/yosh-dev" "$@"
YOSH_COMMAND
/bin/cat > "$stage/linked-command" <<'YOSH_COMMAND'
#!/bin/sh
set -eu
plugin="$HOME/.local/bin/.yosh-codex-plugin"
if [ ! -x "$plugin/yosh-dev" ] || [ ! -f "$plugin/.codex-plugin/plugin.json" ]; then
  printf '%s\n' 'The linked Yosh plugin is unavailable. Link the installed version again with mac.sh --link-plugin.' >&2
  exit 1
fi
if [ "$#" = 1 ] && { [ "$1" = --version ] || [ "$1" = -v ]; }; then
  exec /usr/bin/plutil -extract version raw -o - "$plugin/.codex-plugin/plugin.json"
fi
exec "$plugin/yosh-dev" "$@"
YOSH_COMMAND
matches_cli() { [ -f "$cli" ] && [ ! -L "$cli" ] && [ -x "$cli" ] && /usr/bin/cmp -s "$1" "$cli"; }
if [ -e "$cli" ] || [ -L "$cli" ]; then
  matches_cli "$stage/release-command" || matches_cli "$stage/linked-command" || fail "Another file already uses $cli."
fi
found="$(command -v yosh || true)"
[ -z "$found" ] || [ "$found" = "$cli" ] || fail "A yosh command is already on PATH at $found."

interactive=false
reuse_link=false
if [ -z "$link_plugin" ] && matches_cli "$stage/linked-command"; then
  case "$#:${1:-}" in
    0:) interactive=true ;;
    1:--install-only) ;;
    *) fail 'This CLI uses an explicitly linked Codex plugin. Use --link-plugin to select a different installed version.' ;;
  esac
  link_plugin="$(/usr/bin/readlink "$binding")" || fail 'Link the installed Yosh plugin again with --link-plugin.'
  reuse_link=true
fi
if [ -n "$link_plugin" ]; then
  case "$link_plugin" in /*) ;; *) fail 'Provide an absolute installed plugin directory.' ;; esac
  parent="${CODEX_HOME:-$home/.codex}/plugins/cache/yosh-standalone-testing/yosh-local-dev"
  parent="$(CDPATH= cd -- "$parent" && pwd -P)" || fail 'The installed Yosh plugin cache does not exist.'
  [ ! -L "$link_plugin" ] && plugin="$(CDPATH= cd -- "$link_plugin" && pwd -P)" || fail 'The selected plugin directory does not exist.'
  manifest="$plugin/.codex-plugin/plugin.json"
  [ "${plugin%/*}" = "$parent" ] && [ -f "$manifest" ] &&
    [ "$(/usr/bin/plutil -extract name raw -o - "$manifest")" = yosh-local-dev ] &&
    [ "$(/usr/bin/plutil -extract version raw -o - "$manifest")" = "${plugin##*/}" ] &&
    [ -x "$plugin/yosh-dev" ] && [ -x "$plugin/runtime/node" ] &&
    [ -f "$plugin/runtime/standalone.cjs" ] && [ -f "$plugin/runtime/manifest.json" ] ||
    fail 'The selected directory is not an installed Yosh plugin with a matching version and runtime.'
  desired="$stage/linked-command"
else
  interactive=true
  archive=
  checksum=
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --archive)
        [ -z "$archive" ] && [ -n "${2:-}" ] || fail 'Provide one local ZIP path.'
        archive=$2; shift 2 ;;
      --sha256-file)
        [ -z "$checksum" ] && [ -n "${2:-}" ] || fail 'Provide one local SHA-256 file path.'
        checksum=$2; shift 2 ;;
      --install-only) interactive=false; shift ;;
      *) fail "Unknown option: $1" ;;
    esac
  done
  if [ -z "$archive" ] && [ -z "$checksum" ]; then
    [ "$(/usr/bin/uname -s)" = Darwin ] && [ "$(/usr/bin/uname -m)" = arm64 ] ||
      fail 'This preview requires an Apple Silicon Mac.'
    url=https://2049-web.vercel.app/downloads/yosh-0.2.20-macos-installer.1.zip
    bundle="$stage/website.zip"
    # NSURLSession honors system proxies and PAC. Explicit shell proxy settings
    # (including exclusions) keep curl's transport.
    native_proxy=false
    if [ -z "${HTTPS_PROXY:-}${https_proxy:-}${ALL_PROXY:-}${all_proxy:-}${NO_PROXY:-}${no_proxy:-}" ] &&
       /usr/sbin/scutil --proxy | /usr/bin/awk '
         $1 ~ /^(HTTPSEnable|ProxyAutoConfigEnable|ProxyAutoDiscoveryEnable)$/ && $3 == 1 { enabled = 1 }
         END { exit !enabled }'; then
      native_proxy=true
    fi
    total=79710718
    chunk_size=2097152
    part="$stage/part"
    headers="$stage/headers"
    get_range() {
      : > "$part"; : > "$headers"
      if [ "$native_proxy" = true ]; then
        /usr/bin/nscurl --ignore-location -m 45 -H 'Accept-Encoding: identity' -r "$first-$last" -D "$headers" -o "$part" "$url"
      else
        /usr/bin/curl -q --proto '=https' --tlsv1.2 --connect-timeout 8 --max-time 45 -fsS \
          -H 'Accept-Encoding: identity' -r "$first-$last" -D "$headers" -o "$part" "$url"
      fi
    }
    # Some NSURLSession failures return exit zero and a truncated file. Check the
    # final HTTP response and byte count before retaining a range between retries.
    : > "$bundle"
    first=0
    while [ "$first" -lt "$total" ]; do
      last=$((first + chunk_size - 1))
      if [ "$last" -ge "$total" ]; then last=$((total - 1)); fi
      attempt=1
      while :; do
        if get_range; then
          received="$(/usr/bin/stat -f %z "$part")"
          response="$(/usr/bin/awk '
            { sub(/\r$/, "") }
            /^HTTP\// { code = $2; range = ""; next }
            tolower($1) == "content-range:" { range = tolower($2) " " $3 }
            END { if (range != "") print code, range; else print code }
          ' "$headers")"
          if [ "$response" = "206 bytes $first-$last/$total" ] && [ "$received" -eq "$((last - first + 1))" ]; then
            /bin/cat "$part" >> "$bundle"
            first=$((last + 1))
            break
          fi
          if [ "$response" = 200 ] && [ "$received" -eq "$total" ]; then
            /bin/mv -f "$part" "$bundle"
            first=$total
            break
          fi
        fi
        [ "$attempt" -lt 3 ] || fail "Cannot download bytes $first-$last of the Mac package. Try the website ZIP download."
        printf 'Retrying Mac download at byte %s.\n' "$first" >&2
        attempt=$((attempt + 1))
      done
    done
    digest="$(/usr/bin/shasum -a 256 < "$bundle" | /usr/bin/awk '{print $1}')"
    [ "$digest" = 56e8a784b22ad339acc4ca9098f2e6ddd745647aa01a427c72f39e65eadde406 ] ||
      fail 'The website ZIP checksum does not match.'
    archive="$stage/yosh-local-dev.zip"
    checksum="$stage/release.sha256"
    /usr/bin/unzip -p "$bundle" 'Yosh-0.2.20/resources/yosh-local-dev.zip' > "$archive" ||
      fail 'The website download does not contain the expected Yosh release.'
    # The embedded release installer checks this pinned digest before extracting.
    printf '%s\n' bb08a7150ff048435c62b08cae5c526a4d2f674a5dec9fe592b904a0f95e8f94 > "$checksum"
  fi
  /bin/sh "$stage/install-yosh.sh" --archive "$archive" --sha256-file "$checksum" --install-only
  desired="$stage/release-command"
fi

/bin/mkdir -p "$bin"
# Prepare on the same filesystem so publishing the command and binding is atomic.
publish="$(/usr/bin/mktemp -d "$bin/.yosh.XXXXXXXX")"
trap '/bin/rm -rf -- "$publish" "$stage"' EXIT
if [ -n "$link_plugin" ]; then
  if [ -e "$binding" ] || [ -L "$binding" ]; then
    [ -L "$binding" ] && { matches_cli "$stage/linked-command" || [ "$(/usr/bin/readlink "$binding")" = "$plugin" ]; } ||
      fail "Another file already uses $binding."
  fi
  if [ "$(/usr/bin/readlink "$binding" 2>/dev/null || true)" != "$plugin" ]; then
    /bin/ln -s "$plugin" "$publish/plugin"
    /bin/mv -fh "$publish/plugin" "$binding"
  fi
fi
if ! matches_cli "$desired"; then
  /bin/cp "$desired" "$publish/yosh"
  /bin/chmod 700 "$publish/yosh"
  if matches_cli "$stage/release-command"; then
    # Upgrade only the exact previously shipped preview command when explicitly linking.
    /bin/mv -f "$publish/yosh" "$cli"
  else
    /bin/ln -h "$publish/yosh" "$cli" 2>/dev/null || matches_cli "$desired" || fail "Unable to install at $cli."
  fi
fi

# Append the directory to PATH without shadowing other commands. Preserve
# bash's existing login-file precedence and zsh's configured startup directory.
path_line='case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$PATH:$HOME/.local/bin" ;; esac'
append_path() {
  file=$1
  [ ! -L "$file" ] && { [ ! -e "$file" ] || [ -f "$file" ]; } || fail "Cannot update $file automatically. Add $bin to PATH."
  if ! /usr/bin/grep -Fqx -- "$path_line" "$file" 2>/dev/null; then
    printf '\n# Yosh CLI\n%s\n' "$path_line" >> "$file" || fail "Add $bin to PATH in $file."
  fi
}
if [ -z "$link_plugin" ] || [ "$(command -v yosh || true)" != "$cli" ]; then
  case "${SHELL:-/bin/zsh}" in
    */zsh) append_path "${ZDOTDIR:-$home}/.zshrc" ;;
    */bash)
      append_path "$home/.bashrc"
      if [ -e "$home/.bash_profile" ]; then append_path "$home/.bash_profile"
      elif [ -e "$home/.bash_login" ]; then append_path "$home/.bash_login"
      else append_path "$home/.profile"; fi ;;
    */sh) append_path "$home/.profile" ;;
    */fish)
      directory="${XDG_CONFIG_HOME:-$home/.config}/fish"
      /bin/mkdir -p "$directory"
      path_line='fish_add_path --append "$HOME/.local/bin"'
      append_path "$directory/config.fish" ;;
    *) printf 'Add %s to PATH in your shell settings.\n' "$bin" ;;
  esac
fi
printf 'Installed %s. In a new terminal, run: yosh --version\n' "$cli"
if [ "$interactive" = true ]; then
  if [ "$reuse_link" = true ]; then
    set -- "$plugin/yosh-dev" install-agents --interactive
  else
    set -- "$package_root/Install.command" --interactive
  fi
  if [ ! -t 0 ] && [ -t 1 ] && ( : < /dev/tty ) 2>/dev/null; then
    "$@" < /dev/tty
  else
    "$@"
  fi
fi
}
# A cut anywhere before the final fi must leave the installer uncalled.
if :; then install_yosh "$@"; fi
