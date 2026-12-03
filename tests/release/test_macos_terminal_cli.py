"""Exercise the published Mac terminal installer in a private home on Apple Silicon."""
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import platform
import pty
import shlex
import subprocess
from threading import Thread
import unittest
import zipfile
from pathlib import Path

import test_install_yosh as fixture

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/install-yosh-macos-cli.sh"


@unittest.skipUnless(platform.system() == "Darwin" and platform.machine() == "arm64", "Apple Silicon only")
class MacTerminalCliTests(unittest.TestCase):
    setUp = fixture.InstallYoshTests.setUp
    make_zip = fixture.InstallYoshTests.make_zip
    add_entry = staticmethod(fixture.InstallYoshTests.add_entry)

    def environment(self):
        return {"HOME": str(self.home), "SHELL": "/bin/zsh", "PATH": "/usr/bin:/bin",
                "TMPDIR": str(self.home.parent)}

    def run_script(self, *arguments):
        return subprocess.run(["/bin/sh", str(SCRIPT), *arguments], env=self.environment(),
                              capture_output=True, text=True, timeout=10)

    def version(self):
        result = subprocess.run(["/bin/zsh", "-ic", "yosh --version"], env=self.environment(),
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def cached_plugin(self, version):
        plugin = self.home / ".codex/plugins/cache/yosh-standalone-testing/yosh-local-dev" / version
        (plugin / ".codex-plugin").mkdir(parents=True)
        (plugin / ".codex-plugin/plugin.json").write_text(json.dumps({"name": "yosh-local-dev", "version": version}))
        (plugin / "runtime").mkdir()
        for name in ["yosh-dev", "runtime/node", "runtime/standalone.cjs"]:
            path = plugin / name
            path.write_text("#!/bin/sh\nprintf '[%s]\\n' \"$@\"\n")
            path.chmod(0o700)
        (plugin / "runtime/manifest.json").write_text("{}")
        return plugin

    def archive_args(self):
        return ["--archive", str(self.archive), "--sha256-file", str(self.checksum)]

    def website_fixture(self, *, corrupt=False):
        self.make_zip()
        expected = self.checksum.read_text().split()[0]
        folder = self.home.parent
        bundle = folder / "website.zip"
        with zipfile.ZipFile(bundle, "w") as archive:
            archive.writestr("Yosh-0.2.20/resources/yosh-local-dev.zip",
                             b"wrong content" if corrupt else self.archive.read_bytes())
            archive.writestr("Yosh-0.2.20/Install.command", 'touch "$HOME/unexpected"')
        fetch = folder / "curl-fixture"
        fetch.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$TMPDIR/request"\n'
                         'while [ "$1" != "-D" ]; do shift; done\n'
                         'echo "HTTP/2 200" > "$2"\n'
                         'while [ "$1" != "-o" ]; do shift; done\ncp "$TMPDIR/website.zip" "$2"\n')
        fetch.chmod(0o700)
        body = SCRIPT.read_text()
        # Leave the immutable embedded installer intact. Replace only the outer HTTPS
        # transport and digest so this regression needs neither a network nor an 80 MB fixture.
        inner, wrapper = body.rsplit("\nYOSH_RELEASE_INSTALLER\n", 1)
        pin = "bb08a7150ff048435c62b08cae5c526a4d2f674a5dec9fe592b904a0f95e8f94"
        self.assertIn(pin, wrapper)
        system_proxy = folder / "scutil"
        system_proxy.write_text('#!/bin/sh\necho "  HTTPSEnable : 1"\n')
        system_proxy.chmod(0o700)
        for binary in ["/usr/bin/curl", "/usr/bin/nscurl"]:
            wrapper = wrapper.replace(binary + " ", shlex.quote(str(fetch)) + " ")
        wrapper = wrapper.replace("/usr/sbin/scutil ", shlex.quote(str(system_proxy)) + " ").replace(pin, expected)
        wrapper = wrapper.replace("79710718", str(bundle.stat().st_size)).replace(
            "56e8a784b22ad339acc4ca9098f2e6ddd745647aa01a427c72f39e65eadde406",
            hashlib.sha256(bundle.read_bytes()).hexdigest())
        script = folder / "mac.sh"
        script.write_text(inner + "\nYOSH_RELEASE_INSTALLER\n" + wrapper)
        return script

    def test_online_installs_only_verified_release_from_website(self):
        script = self.website_fixture()
        subprocess.run(["/bin/sh", str(script), "--install-only"], env=self.environment(),
                       capture_output=True, text=True, check=True, timeout=10)
        request = (self.home.parent / "request").read_text().splitlines()
        self.assertIn("https://2049-web.vercel.app/downloads/yosh-0.2.20-macos-installer.1.zip", request)
        self.assertIn("--ignore-location", request)  # The configured Mac system proxy uses NSURLSession.
        self.assertEqual(self.version(), "0.2.20")
        self.assertFalse((self.home / "unexpected").exists())
        subprocess.run(["/bin/sh", str(script), "--install-only"],
                       env={**self.environment(), "https_proxy": "http://localhost:1234"},
                       capture_output=True, check=True, timeout=10)
        self.assertIn("--proto", (self.home.parent / "request").read_text().splitlines())

    def test_rejects_corrupt_website_release_and_never_downloads_for_offline_or_invalid_flags(self):
        script = self.website_fixture(corrupt=True)
        def run(*args):
            return subprocess.run(["/bin/sh", str(script), *args], env=self.environment(),
                                  capture_output=True, text=True, timeout=10)
        result = run("--install-only")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("checksum", result.stderr.lower())
        self.assertFalse((self.home / ".local/bin/yosh").exists())
        request = self.home.parent / "request"
        request.unlink()
        for flags in [["--invalid"], ["--archive"], ["--sha256-file", str(self.checksum)]]:
            self.assertNotEqual(run(*flags).returncode, 0)
        run("--help").check_returncode()
        run(*self.archive_args(), "--install-only").check_returncode()
        self.assertFalse(request.exists())

    def test_native_resumes_truncated_ranges_and_checks_headers_before_appending(self):
        script = self.website_fixture()
        folder = self.home.parent
        data = (folder / "website.zip").read_bytes()
        requests = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                value = self.headers.get("Range", "")
                requests.append(value)
                if not value.startswith("bytes="):
                    self.send_error(400)
                    return
                start, end = map(int, value[6:].split("-"))
                attempt = requests.count(value)
                content = data[start:end + 1]
                self.send_response(206)
                claimed = 0 if start == 512 and attempt == 1 else start
                self.send_header("Content-Range", f"bytes {claimed}-{end}/{len(data)}")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content[:10] if start == 512 and attempt == 2 else content)

            def log_message(self, *args):
                pass
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            server_thread = Thread(target=server.serve_forever, daemon=True)
            server_thread.start()
            url = f"http://127.0.0.1:{server.server_port}/yosh.zip"
            mock = shlex.quote(str(folder / "curl-fixture"))
            patched = script.read_text().replace("https://2049-web.vercel.app/downloads/yosh-0.2.20-macos-installer.1.zip", url)
            patched = patched.replace(mock + " --ignore-location", "/usr/bin/nscurl --ignore-location")
            script.write_text(patched.replace("chunk_size=2097152", "chunk_size=512"))
            try:
                result = subprocess.run(["/bin/sh", str(script), "--install-only"], env=self.environment(),
                                        capture_output=True, text=True, timeout=30)
            finally:
                server.shutdown()
                server_thread.join()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(requests.count("bytes=0-511"), 1)
        self.assertEqual(requests.count("bytes=512-1023"), 3)
        self.assertEqual(self.version(), "0.2.20")

    def test_rejects_outer_checksum_mismatch_even_with_valid_inner_zip(self):
        script = self.website_fixture()
        path = self.home.parent / "website.zip"
        data = path.read_bytes().replace(b"unexpected", b"Unexpected")
        self.assertNotEqual(data, path.read_bytes())
        path.write_bytes(data)
        result = subprocess.run(["/bin/sh", str(script), "--install-only"], env=self.environment(),
                                capture_output=True, text=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("checksum", result.stderr.lower())
        self.assertFalse((self.home / ".local/bin/yosh").exists())

    def test_link_only_uses_explicit_installed_version_and_preserves_other_versions(self):
        active = self.cached_plugin("0.2.23")
        self.cached_plugin("0.2.24")
        for _ in range(2):
            result = self.run_script("--link-plugin", str(active))
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.installation.parent.exists())
        self.assertEqual(self.version(), "0.2.23")
        args = ["get-started", "with spaces"]
        result = subprocess.run([str(self.home / ".local/bin/yosh"), *args],
                                env=self.environment(), text=True, capture_output=True, check=True)
        self.assertEqual(result.stdout.splitlines(), [f"[{arg}]" for arg in args])
        self.assertEqual((self.home / ".zshrc").read_text().count("# Yosh CLI"), 1)
        (active / ".codex-plugin/plugin.json").unlink()
        result = subprocess.run([str(self.home / ".local/bin/yosh"), "--version"],
                                env=self.environment(), capture_output=True)
        self.assertNotEqual(result.returncode, 0)

    def test_link_upgrades_previous_preview_command_and_reruns_keep_explicit_selection(self):
        self.make_zip()
        self.run_script(*self.archive_args(), "--install-only").check_returncode()
        self.assertEqual(self.version(), "0.2.20")
        original = self.cached_plugin("0.2.23")
        older = self.cached_plugin("0.2.21")
        for plugin in (original, older):
            self.run_script("--link-plugin", str(plugin)).check_returncode()
            self.assertEqual(self.version(), plugin.name)
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("[install-agents]\n[--interactive]", result.stdout)
        self.assertEqual(self.version(), older.name)

    def test_truncated_stream_leaves_home_unchanged(self):
        data = SCRIPT.read_text().rstrip()
        command = ["/bin/sh", "-s", "--", "--install-only"]
        for cut in (data.index("YOSH_RELEASE_INSTALLER") + 1, data.rindex("fi") + 1):
            result = subprocess.run(command, env=self.environment(), input=data[:cut],
                                    capture_output=True, text=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(list(self.home.iterdir()), [])
            self.assertFalse(list(self.home.parent.glob("yosh-mac.*")))

    def test_rejects_mismatched_plugin_before_installing_cli(self):
        plugin = self.cached_plugin("0.2.23")
        (plugin / ".codex-plugin/plugin.json").write_text('{"name":"other","version":"0.2.23"}')
        self.assertNotEqual(self.run_script("--link-plugin", str(plugin)).returncode, 0)
        self.assertFalse((self.home / ".local/bin/yosh").exists())

    def test_piped_installer_preserves_controlling_terminal_for_menu(self):
        self.make_zip()
        self.run_script(*self.archive_args(), "--install-only").check_returncode()
        menu = self.installation / fixture.PACKAGE / "Install.command"
        menu.write_text('#!/bin/sh\ntest -t 0 && test -t 1 && echo yes > "$HOME/menu-opened"\n')
        command = "cat " + shlex.quote(str(SCRIPT)) + " | /bin/sh -s -- " + shlex.join(self.archive_args())
        args = ["/bin/sh", "-c", command]
        pid, fd = pty.fork()
        if pid == 0:
            os.execve("/bin/sh", args, self.environment())
        try:
            while os.read(fd, 4096):
                pass
        except OSError:
            pass
        finally:
            os.close(fd)
        self.assertEqual(os.waitpid(pid, 0)[1], 0)
        self.assertEqual((self.home / "menu-opened").read_text(), "yes\n")
        self.assertEqual(self.version(), "0.2.20")

    def test_registration_failure_preserves_version_command(self):
        self.make_zip()
        self.run_script(*self.archive_args(), "--install-only").check_returncode()
        (self.home / ".local/bin/yosh").unlink()
        menu = self.installation / fixture.PACKAGE / "Install.command"
        menu.write_text("#!/bin/sh\nexit 19\n")
        self.assertEqual(self.run_script(*self.archive_args()).returncode, 19)
        self.assertEqual(self.version(), "0.2.20")


if __name__ == "__main__":
    unittest.main()
