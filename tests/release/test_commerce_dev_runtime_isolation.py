"""Build the same JavaScript entry points as Stable and check their Commerce Dev boundary."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
COMMERCE_DEV_INPUTS = {
    "owner-files.ts",
    "product-checkout-handler.ts",
    "product-purchase.ts",
    "product-purchase-contract.ts",
}
COMMERCE_DEV_MARKERS = (
    b"request_product_purchase",
    b"get_product_purchase",
    b"/api/agent/product-purchases",
)


class CommerceDevRuntimeIsolationTests(unittest.TestCase):
    def test_standard_pay_bundle_excludes_product_checkout_surface(self):
        for entry in ("pay-dev-backend", "pay-dev-mcp"):
            with self.subTest(entry=entry), tempfile.TemporaryDirectory() as temporary:
                bundle = Path(temporary) / "runtime.cjs"
                metafile = Path(temporary) / "meta.json"
                subprocess.run(
                    [
                        str(ROOT / "node_modules/.bin/esbuild"), f"scripts/{entry}.ts",
                        "--bundle", "--platform=node", "--target=node24", "--format=cjs",
                        "--define:__YOSH_RC5__=true", "--minify-syntax", "--log-level=error",
                        f"--metafile={metafile}", f"--outfile={bundle}",
                    ],
                    cwd=ROOT,
                    check=True,
                )
                inputs = {Path(name).name for name in json.loads(metafile.read_text())["inputs"]}
                self.assertFalse(inputs & COMMERCE_DEV_INPUTS)
                runtime = bundle.read_bytes()
                for marker in COMMERCE_DEV_MARKERS:
                    self.assertNotIn(marker, runtime, marker.decode())


if __name__ == "__main__":
    unittest.main()
