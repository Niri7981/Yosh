import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repo = fileURLToPath(new URL('../', import.meta.url));
const source = join(repo, 'standalone', 'portable-installer');
const output = join(repo, 'build.noindex', 'portable-installer');
mkdirSync(output, { recursive: true });
const staging = mkdtempSync(join(output, 'build-'));
const pkg = join(staging, 'package');
try {
  mkdirSync(pkg);
  cpSync(join(source, 'bin'), join(pkg, 'bin'), { recursive: true });
  cpSync(join(source, 'package.json'), join(pkg, 'package.json'));
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  const { metafile } = await build({
    metafile: true,
    define: { __YOSH_PORTABLE_VERSION__: JSON.stringify(manifest.version) },
    absWorkingDir: repo,
    entryPoints: { 'yosh-mcp': 'scripts/portable-yosh-mcp.ts', 'windows-wallet': 'src/modules/platform/windows-wallet.ts',
      'verify-mcp': 'standalone/portable-installer/src/verify-mcp.mjs' },
    outdir: join(pkg, 'dist'), outExtension: { '.js': '.cjs' },
    bundle: true, platform: 'node', target: 'node24', format: 'cjs'
  });
  const noticeCount = writeNotices(metafile);
  const npmCli = process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : realpathSync(process.env.PATH.split(delimiter).map(dir => join(dir,'npm')).find(existsSync));
  const result = spawnSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', staging],
    { cwd: pkg, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr || 'npm pack failed');
  const [packed] = JSON.parse(result.stdout);
  if (packed.version !== manifest.version) throw new Error('npm pack reported an unexpected version');
  const expected = ['package.json', 'dist/verify-mcp.cjs', 'THIRD-PARTY-NOTICES.txt', 'bin/install.mjs', 'bin/yosh.mjs', 'dist/yosh-mcp.cjs', 'dist/windows-wallet.cjs'].sort();
  if (JSON.stringify(packed.files.map(f => f.path).sort()) !== JSON.stringify(expected)) throw new Error('Unexpected portable package inventory');
  rmSync(join(output, 'package'), { recursive: true, force: true });
  renameSync(pkg, join(output, 'package'));
  renameSync(join(staging, packed.filename), join(output, packed.filename));
  console.log(join(output, packed.filename));
  console.log(noticeCount + ' bundled npm packages with notices');
} finally {
  rmSync(staging, { recursive: true, force: true });
}

function writeNotices(metafile) {
  const sourcesDir = join(source, 'license-sources');
  const extra = JSON.parse(readFileSync(join(sourcesDir, 'sources.json'), 'utf8'));
  // Nested node_modules may contain different versions of the same dependency.
  const directories = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const match = input.match(/^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) directories.add(match[1]);
  }
  const sections = new Set();
  for (const dir of directories) {
    const root = join(repo, dir);
    const meta = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const id = meta.name + '@' + meta.version;
    const notices = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^(?:licen[cs]e|copying|copyright|notice|third[-_ ]party)(?:[.-]|$)/i.test(entry.name))
      .map(entry => entry.name).sort()
      .map(file => file + '\n' + readFileSync(join(root, file), 'utf8').trimEnd());
    for (const key of extra.packages[id] || []) {
      const { url, file } = extra.sources[key];
      notices.push(url + '\n' + readFileSync(join(sourcesDir, file), 'utf8').trimEnd());
    }
    if (!notices.length) throw new Error('Missing third-party notice for ' + id);
    const repository = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url;
    sections.add([id, repository, ...notices].filter(Boolean).join('\n\n'));
  }
  const separator = '\n\n' + '='.repeat(72) + '\n\n';
  const text = ['Third-party notices for Yosh Portable', ...[...sections].sort()].join(separator) + '\n';
  writeFileSync(join(pkg, 'THIRD-PARTY-NOTICES.txt'), text);
  return sections.size;
}
