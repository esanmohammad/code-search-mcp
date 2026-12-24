/**
 * JS/TS import resolution for the code graph: tsconfig/jsconfig, bundler,
 * babel and jest rules, read statically from invented fixture repos.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  buildAstGraph, buildJsResolveIndex, detectWorkspace, extractScriptSpecifiers, isSafeMapperKey,
  parseJsonc, resolveJsSpecifier, stripLoaderAndQuery, walkDir,
} from '@esankhan3/anvil-knowledge-core';

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'js-resolve-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

const json = (value: unknown): string => JSON.stringify(value);
/** Empty source files. */
const sources = (...paths: string[]): Record<string, string> => Object.fromEntries(paths.map((p) => [p, 'export default 1;\n']));

async function fixture(files: Record<string, string>) {
  const root = makeRepo(files);
  const walked: string[] = [];
  const configs: string[] = [];
  walkDir(root, walked, new Set(), { configs });
  const workspace = detectWorkspace(root);
  const index = await buildJsResolveIndex(root, configs, new Set(walked.map((f) => relative(root, f))), workspace.packages.length ? workspace : undefined);
  return {
    index,
    to: (spec: string, from = 'main.ts'): string | null => resolveJsSpecifier(index, spec, from).target,
    via: (spec: string, from = 'main.ts'): string => resolveJsSpecifier(index, spec, from).via,
  };
}

describe('webpack aliases', () => {
  it('U1: probes an unknown path helper against the repo', async () => {
    const f = await fixture({
      'package.json': json({ name: 'acme-web' }),
      'webpack/webpack.common.js': `const config = require('../config');
const paths = config.utils_paths;
module.exports = () => ({ resolve: { alias: {
  widgets: paths.base('./app/widgets'),
  'store-kit': paths.base('./app/store-kit'),
  helpers: paths.base('./app/helpers'),
  routes: paths.base('./app/routes'),
  missing: paths.base('./app/nowhere'),
} } });
`,
      ...sources('app/widgets/Icon.js', 'app/store-kit/actions/ui.js', 'app/helpers/x.js', 'app/routes/index.js', 'main.js'),
    });
    assert.equal(f.to('store-kit/actions/ui', 'main.js'), 'app/store-kit/actions/ui.js');
    assert.equal(f.via('store-kit/actions/ui', 'main.js'), 'bundler-alias');
    assert.equal(f.to('helpers/x', 'main.js'), 'app/helpers/x.js');
    assert.equal(f.to('routes', 'main.js'), 'app/routes/index.js');
    assert.equal(f.to('missing/x', 'main.js'), null);
    assert.equal(f.index.diagnostics.probed, 4);
    assert.equal(f.index.diagnostics.skipped, 1);
  });

  it('U2: vite array aliases, string and ^regex find', async () => {
    const f = await fixture({
      'package.json': json({ dependencies: { '@scope/pkg': '1' } }),
      'vite.config.ts': `import path from 'node:path';
import { fileURLToPath } from 'node:url';
export default defineConfig({ resolve: { alias: [
  { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
  { find: /^~\\//, replacement: path.resolve(__dirname, 'src') },
] } });
`,
      ...sources('src/api/client.ts', 'src/x.ts', 'main.ts'),
    });
    assert.equal(f.to('@/api/client'), 'src/api/client.ts');
    assert.equal(f.to('~/x'), 'src/x.ts');
    assert.equal(f.to('@scope/pkg'), null);
  });

  it('a regex find without a slash replaces text, as the bundler does', async () => {
    const f = await fixture({
      'package.json': json({ name: 'acme' }),
      'vite.config.ts': `import path from 'node:path';
export default { resolve: { alias: [{ find: /^~/, replacement: path.resolve(__dirname, 'src') }] } };
`,
      ...sources('src/a.ts', 'src/b.ts', 'srcc.ts', 'main.ts'),
    });
    assert.equal(f.to('~/b'), 'src/b.ts');
    assert.equal(f.to('~a'), null, '`srca`, not `src/a`');
    assert.equal(f.to('~c'), 'srcc.ts');
  });

  it('U14: resolve.modules and resolve.roots', async () => {
    const f = await fixture({
      'package.json': json({ name: 'acme' }),
      'webpack.config.js': `const path = require('path');
module.exports = { resolve: { modules: [path.resolve(__dirname, 'src'), 'node_modules'], roots: [path.resolve('./app')] } };
`,
      ...sources('src/pages/Home.js', 'app/assets/x.js', 'main.js'),
    });
    assert.equal(f.to('pages/Home', 'main.js'), 'src/pages/Home.js');
    assert.equal(f.via('pages/Home', 'main.js'), 'bundler-modules');
    assert.equal(f.to('/assets/x', 'main.js'), 'app/assets/x.js');
    assert.equal(f.via('/assets/x', 'main.js'), 'bundler-roots');
  });

  it('reads webpack-chain, craco, rollup, spreads, bindings and ternaries', async () => {
    const f = await fixture({
      'a/package.json': json({ name: 'a' }),
      'a/vue.config.js': `const path = require('path');
function resolve(dir) { return path.join(__dirname, dir); }
module.exports = { chainWebpack: (config) => { config.resolve.alias.set('_c', resolve('src/components')).set('_v', resolve('src/views')); } };
`,
      'b/package.json': json({ name: 'b' }),
      'b/craco.config.js': `const path = require('path');
const shared = { '@shared': path.resolve(__dirname, 'shared') };
const root = __dirname + '/src';
module.exports = { webpack: { alias: { ...shared, '@': root, mode$: process.env.X ? \`\${root}/one\` : \`\${root}/two\`, off: false } } };
`,
      'c/package.json': json({ name: 'c' }),
      'c/rollup.config.mjs': `import alias from '@rollup/plugin-alias';
export default { plugins: [alias({ entries: [{ find: 'lib', replacement: './src' }] })] };
`,
      ...sources('a/src/components/A.js', 'a/src/views/V.js', 'b/shared/s.js', 'b/src/m.js', 'b/src/two.js', 'c/src/r.js'),
    });
    assert.equal(f.to('_c/A', 'a/main.js'), 'a/src/components/A.js');
    assert.equal(f.to('_v/V', 'a/main.js'), 'a/src/views/V.js');
    assert.equal(f.to('@shared/s', 'b/main.js'), 'b/shared/s.js');
    assert.equal(f.to('@/m', 'b/main.js'), 'b/src/m.js');
    assert.equal(f.to('mode', 'b/main.js'), 'b/src/two.js');
    assert.equal(f.to('mode/x', 'b/main.js'), null);
    assert.equal(f.to('lib/r', 'c/main.js'), 'c/src/r.js');
    // Only the file's own package scope.
    assert.equal(f.to('@shared/s', 'c/main.js'), null);
    assert.equal(f.index.diagnostics.skipped, 0);
  });
});

describe('tsconfig and jsconfig', () => {
  it('U3: extends, comments, several targets; a child `paths` replaces the parent map', async () => {
    const f = await fixture({
      'tsconfig.base.json': '{ // base\n  "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["app/*", "legacy/*"], "templates/*": ["templates/*"], }, }, }',
      'tsconfig.json': '{ /* child */ "extends": "./tsconfig.base", }',
      ...sources('app/x.tsx', 'legacy/y.ts', 'templates/t.ts', 'main.ts'),
    });
    assert.equal(f.to('@app/x'), 'app/x.tsx');
    assert.equal(f.to('@app/y'), 'legacy/y.ts');
    assert.equal(f.to('templates/t'), 'templates/t.ts');
    assert.equal(f.via('@app/x'), 'tsconfig-paths');

    const child = await fixture({
      'base.json': json({ compilerOptions: { paths: { '@app/*': ['app/*'] } } }),
      'tsconfig.json': json({ extends: './base.json', compilerOptions: { paths: { '@lib/*': ['lib/*'] } } }),
      ...sources('app/x.ts', 'lib/z.ts'),
    });
    assert.equal(child.to('@app/x'), null);
    assert.equal(child.to('@lib/z'), 'lib/z.ts');
  });

  it('U4: the nearest config wins; a solution config consults its references', async () => {
    const f = await fixture({
      'tsconfig.json': json({ compilerOptions: { paths: { '~/*': ['src/*'] } } }),
      'packages/beta/tsconfig.json': json({ compilerOptions: { paths: { '~/*': ['lib/*'] } } }),
      'apps/web/tsconfig.json': json({ files: [], references: [{ path: './tsconfig.app.json' }, { path: '../../packages/beta' }] }),
      'apps/web/tsconfig.app.json': json({ compilerOptions: { paths: { '#/*': ['./src/*'], '#/exact': ['./src/only.ts'] } } }),
      ...sources('src/a.ts', 'packages/beta/lib/a.ts', 'apps/web/src/c.ts', 'apps/web/src/only.ts'),
    });
    assert.equal(f.to('~/a', 'packages/beta/index.ts'), 'packages/beta/lib/a.ts');
    assert.equal(f.to('~/a', 'main.ts'), 'src/a.ts');
    assert.equal(f.to('#/c', 'apps/web/src/main.ts'), 'apps/web/src/c.ts');
    assert.equal(f.to('#/exact', 'apps/web/src/main.ts'), 'apps/web/src/only.ts');
    assert.equal(f.to('~/a', 'apps/web/src/main.ts'), 'packages/beta/lib/a.ts');
  });

  it('U4: a tsconfig in any ancestor comes before a nearer jsconfig', async () => {
    const f = await fixture({
      'tsconfig.json': json({ compilerOptions: { paths: { 'x/*': ['lib/*'] } } }),
      'app/jsconfig.json': json({ compilerOptions: { paths: { 'x/*': ['other/*'] } } }),
      'web/jsconfig.json': json({ compilerOptions: { paths: { 'y/*': ['./src/*'] } } }),
      ...sources('lib/a.ts', 'app/other/a.ts', 'web/src/b.js'),
    });
    assert.equal(f.to('x/a', 'app/m.ts'), 'lib/a.ts');
    assert.equal(f.to('y/b', 'web/m.js'), null, 'the root tsconfig wins there too');
    const only = await fixture({
      'web/jsconfig.json': json({ compilerOptions: { paths: { 'y/*': ['./src/*'] } } }),
      ...sources('web/src/b.js'),
    });
    assert.equal(only.to('y/b', 'web/deep/m.js'), 'web/src/b.js', 'no tsconfig anywhere: the nearest jsconfig');
  });

  it('U5: baseUrl alone, and never for a declared dependency', async () => {
    const f = await fixture({
      'jsconfig.json': json({ compilerOptions: { baseUrl: '.' } }),
      'package.json': json({ devDependencies: { webpack: '5' } }),
      ...sources('app/utils/h.js', 'webpack/index.js', 'webpack/common.js'),
    });
    assert.equal(f.to('app/utils/h', 'webpack/common.js'), 'app/utils/h.js');
    assert.equal(f.via('app/utils/h', 'webpack/common.js'), 'tsconfig-baseUrl');
    assert.equal(f.to('webpack', 'webpack/common.js'), null);
  });

  it('U6: extends a workspace package; skips one that is not in the repo', async () => {
    const files = {
      'package.json': json({ workspaces: ['packages/*'] }),
      'packages/tsconfig/package.json': json({ name: '@acme/tsconfig' }),
      'packages/tsconfig/tsconfig.json': json({ compilerOptions: { paths: { 'shared/*': ['../../shared/*'] } } }),
      ...sources('shared/s.ts'),
    };
    const local = await fixture({ ...files, 'tsconfig.json': json({ extends: '@acme/tsconfig' }) });
    assert.equal(local.to('shared/s'), 'shared/s.ts');
    assert.equal(local.index.diagnostics.skipped, 0);

    const external = await fixture({ ...files, 'tsconfig.json': json({ extends: '@ext/base', compilerOptions: { baseUrl: '.' } }) });
    assert.equal(external.to('shared/s'), 'shared/s.ts');
    assert.equal(external.index.diagnostics.skipped, 1);
  });
});

describe('jest and babel', () => {
  it('U7: moduleNameMapper without mocks, moduleDirectories', async () => {
    const f = await fixture({
      'package.json': json({ name: 'acme' }),
      'jest.config.js': `module.exports = {
  moduleNameMapper: { '^@lib/(.*)$': '<rootDir>/lib/$1', '\\\\.(css)$': '<rootDir>/__mocks__/style.js', '^ext$': '<rootDir>/__mocks__/ext.js' },
  moduleDirectories: ['node_modules', 'shared', __dirname],
};
`,
      ...sources('lib/a/b.ts', '__mocks__/style.js', '__mocks__/ext.js', 'shared/tools/t.ts', 'src/deep/f.ts'),
    });
    assert.equal(f.to('@lib/a/b'), 'lib/a/b.ts');
    assert.equal(f.via('@lib/a/b'), 'jest-mapper');
    assert.equal(f.to('ext'), null);
    assert.equal(f.to('./x.css'), null);
    assert.equal(f.to('tools/t', 'src/deep/f.ts'), 'shared/tools/t.ts');
    assert.equal(f.to('src/deep/f', 'src/deep/f.ts'), 'src/deep/f.ts');
  });

  it('reads jest settings from package.json', async () => {
    const f = await fixture({
      'web/package.json': json({ jest: { rootDir: 'src', moduleNameMapper: { '^@/(.*)$': '<rootDir>/$1' }, modulePaths: ['<rootDir>/vendored'] } }),
      ...sources('web/src/a.js', 'web/src/vendored/v.js'),
    });
    assert.equal(f.to('@/a', 'web/src/main.js'), 'web/src/a.js');
    assert.equal(f.to('v', 'web/src/main.js'), 'web/src/vendored/v.js');
  });

  it('U8: babel module-resolver root and alias, as code and as JSON', async () => {
    const files = sources('src/util/x.js', 'src/components/A.jsx', 'main.js');
    const code = await fixture({
      ...files,
      'babel.config.js': `module.exports = { plugins: [['module-resolver', { root: ['./src'], alias: { '#util': './src/util' } }]] };\n`,
    });
    const data = await fixture({
      ...files,
      '.babelrc': json({ env: { test: { plugins: [['babel-plugin-module-resolver', { root: './src/**', alias: { '#util': './src/util' } }]] } } }),
    });
    for (const f of [code, data]) {
      assert.equal(f.to('#util/x', 'main.js'), 'src/util/x.js');
      assert.equal(f.via('#util/x', 'main.js'), 'babel-alias');
      assert.equal(f.to('components/A', 'main.js'), 'src/components/A.jsx');
      assert.equal(f.via('components/A', 'main.js'), 'babel-root');
    }
  });

  it('babel regex alias keys: the safe subset, with \\1 captures', async () => {
    const files = sources('src/icons/home.js', 'src/pages/a/index.js', 'main.js');
    const alias = { '^@icons/(.+)$': './src/icons/\\1', '^page-(a|b)$': './src/pages/$1', '^(a+)+$': './src/x' };
    const code = await fixture({
      ...files,
      'babel.config.js': `module.exports = { plugins: [['module-resolver', { alias: ${json(alias)} }]] };\n`,
    });
    const data = await fixture({ ...files, '.babelrc': json({ plugins: [['module-resolver', { alias }]] }) });
    for (const f of [code, data]) {
      assert.equal(f.to('@icons/home', 'main.js'), 'src/icons/home.js');
      assert.equal(f.via('@icons/home', 'main.js'), 'babel-alias');
      assert.equal(f.to('page-a', 'main.js'), 'src/pages/a/index.js');
      assert.equal(f.to('aaa', 'main.js'), null);
      assert.equal(f.index.diagnostics.skipped, 1, 'the unsafe key');
    }
  });
});

describe('specifier forms', () => {
  it('U9: loader prefixes and query or fragment suffixes are dropped', async () => {
    assert.equal(stripLoaderAndQuery('raw-loader!./tpl.html'), './tpl.html');
    assert.equal(stripLoaderAndQuery('!!css-loader!./a.css'), './a.css');
    assert.equal(stripLoaderAndQuery('./worker.ts?worker'), './worker.ts');
    assert.equal(stripLoaderAndQuery('./a#frag'), './a');
    assert.equal(stripLoaderAndQuery('#util/x'), '#util/x');
    const f = await fixture({
      'package.json': '{}',
      'webpack.config.js': `module.exports = { resolve: { alias: { widgets: './widgets' } } };\n`,
      ...sources('widgets/Icon.js', 'worker.ts', 'a.js', 'main.js'),
    });
    assert.equal(f.to('widgets/Icon?inline', 'main.js'), 'widgets/Icon.js');
    assert.equal(f.to('./worker.ts?worker', 'main.js'), 'worker.ts');
    assert.equal(f.to('./a#frag', 'main.js'), 'a.js');
    assert.equal(f.to('raw-loader!./tpl.html', 'main.js'), null);
    assert.equal(f.to('!!css-loader!./a.css', 'main.js'), null);
    assert.equal(f.to(`./${'a'.repeat(600)}`, 'main.js'), null);
  });

  it('U10: a Meteor app root serves root-absolute imports', async () => {
    const f = await fixture({ '.meteor/release': 'METEOR@3\n', ...sources('imports/api/x.js', 'client/main.js') });
    assert.equal(f.to('/imports/api/x', 'client/main.js'), 'imports/api/x.js');
    assert.equal(f.via('/imports/api/x', 'client/main.js'), 'meteor-root');
    assert.equal(f.to('meteor/mongo', 'client/main.js'), null);
  });

  it('U12: TS-ESM `.js` specifiers and folder indexes', async () => {
    const f = await fixture(sources('x.ts', 'y.tsx', 'm.mts', 'Comp/index.tsx', 'plain/index.mjs', 'main.ts'));
    assert.equal(f.to('./x.js'), 'x.ts');
    assert.equal(f.to('./y.js'), 'y.tsx');
    assert.equal(f.to('./m.mjs'), 'm.mts');
    assert.equal(f.to('./Comp'), 'Comp/index.tsx');
    assert.equal(f.to('./plain'), 'plain/index.mjs');
    assert.equal(f.to('../../x'), 'x.ts', '.. is clamped at the root');
  });

  it('U15: nuxt and vue-cli defaults', async () => {
    const f = await fixture({
      'site/package.json': '{}',
      'site/nuxt.config.js': 'export default {};\n',
      'app/package.json': json({ devDependencies: { '@vue/cli-service': '5' } }),
      ...sources('site/components/A.js', 'app/src/components/A.js'),
    });
    assert.equal(f.to('~/components/A', 'site/pages/p.js'), 'site/components/A.js');
    assert.equal(f.to('@@/components/A', 'site/pages/p.js'), 'site/components/A.js');
    assert.equal(f.to('@/components/A', 'app/src/main.js'), 'app/src/components/A.js');
  });

  it('JSONC keeps comment-like text inside strings', () => {
    assert.deepEqual(parseJsonc('{"a": "// not, }", /* c */ "b": ["/*x*/",], // d\n}'), { a: '// not, }', b: ['/*x*/'] });
    assert.equal(parseJsonc('{'), undefined);
  });
});

describe('graph import edges', () => {
  const barrel = `export * from './b';\nexport { one } from './one';\n`;
  const main = `import {
  a,
  b
} from 'widgets/a';
import './d';
const lazy = () => import('./c');
import legacy = require('./e');
/* import { gone } from './f'; */
`;

  it('U11: multi-line, re-export, dynamic and side-effect imports become edges', async () => {
    const root = makeRepo({
      'package.json': '{}',
      'tsconfig.json': json({ compilerOptions: { paths: { 'widgets/*': ['app/widgets/*'] } } }),
      'main.ts': main,
      'barrel.ts': barrel,
      // `uses` edges need the target walked first: `app/` sorts before the importer.
      'app/widgets/a.ts': 'export const a = 1;\nexport const b = 2;\n',
      'one.ts': 'export const one = 1;\n',
      ...sources('b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'),
    });
    const graph = await buildAstGraph(root, {});
    const imports = (from: string) => graph.links.filter((e) => e.source === from && e.type === 'imports').map((e) => e.target).sort();
    assert.deepEqual(imports('main.ts'), ['app/widgets/a.ts', 'c.ts', 'd.ts', 'e.ts']);
    assert.deepEqual(imports('barrel.ts'), ['b.ts', 'one.ts']);
    assert.ok(graph.links.some((e) => e.source === 'main.ts' && e.target === 'app/widgets/a.ts::b' && e.type === 'uses'));
  });

  it('scans the whole text when a file cannot be parsed', () => {
    assert.deepEqual(
      extractScriptSpecifiers(`${barrel}import {\n  a,\n} from 'widgets/a';\nimport './d';\nimport('./c');\nrequire('raw-loader!./t');\n`).sort(),
      ['./b', './c', './d', './one', 'raw-loader!./t', 'widgets/a'],
    );
  });
});

describe('U13: hostile configs', () => {
  const hostileKeys = ['^(a+a?)+$', '^(a|a)+$', '^(a|aa)+$', '^(.*a){12}$', '^((a+))+$', '^(\\w|\\d)+$'];

  it('compiles only the safe key subset', () => {
    for (const key of [...hostileKeys, '^(png|jpe?g)$', 'a(.*)b(.*)c', '^(.*)(.*)(.*)$', 'a{2}', 'x'.repeat(201), `^${'(a|a)'.repeat(30)}b`, `^${'(|)'.repeat(40)}b`]) {
      assert.equal(isSafeMapperKey(key), false, key);
    }
    for (const key of ['^@lib/(.*)$', '^fecommon/(.*)$', '\\.(css|less)$', '^@/(.+)/[a-z]$', 'module_(.*)', '^(?:lib|app)/x$', '\\.(css|less|scss|sass|png|jpg|jpeg|gif|svg)$', '^[(|]x(a|b)(c|d)$']) {
      assert.equal(isSafeMapperKey(key), true, key);
    }
  });

  it('skips, stops or caps what is over a limit, without throwing', async () => {
    // tsconfig → t0 → … → t11: the tenth `extends` reaches t9.
    const chain = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
      `deep/t${i}.json`,
      json({
        ...(i < 11 ? { extends: `./t${i + 1}.json` } : {}),
        ...(i === 9 ? { compilerOptions: { paths: { 'near/*': ['./*'] } } } : {}),
        ...(i === 10 ? { compilerOptions: { baseUrl: '.' } } : {}),
      }),
    ]));
    const many = Array.from({ length: 600 }, (_, i) => `k${i}: './src',`).join(' ');
    const started = Date.now();
    const f = await fixture({
      'package.json': '{}',
      ...chain,
      'deep/tsconfig.json': json({ extends: './t0.json' }),
      'big/package.json': '{}',
      'big/webpack.big.js': `// ${'x'.repeat(300_000)}\nmodule.exports = { resolve: { alias: { big: './src' } } };\n`,
      'jest.config.js': `module.exports = { moduleNameMapper: { ${hostileKeys.map((k) => `${json(k)}: '<rootDir>/src/$1'`).join(', ')} } };\n`,
      'many/package.json': '{}',
      'many/webpack.config.js': `module.exports = { resolve: { alias: { ${many} } } };\n`,
      'evil/package.json': '{}',
      'evil/webpack.config.js': `const s = '${'y'.repeat(1000)}';
const long = s + s + s + s + s;
const a = 'aa'; const b = a + a; const c = b + b; const d = c + c; const e = d + d; const g = e + e; const h = g + g;
const n = require('path').join('x', 'y');
const w = join(${Array(20_000).fill('n').join(', ')});
module.exports = { resolve: { alias: {
  out: '../../../etc', long: long, chained: h, wide: w,
  twenty: [${Array.from({ length: 20 }, (_, i) => `'./t${i}'`).join(', ')}],
  loop: 'loop/again',
} } };
`,
      ...sources('many/src/m.js', 'evil/t15.js', 'evil/t19.js', 'deep/near.ts', 'main.ts'),
    });
    assert.equal(f.to('near/near', 'deep/main.ts'), 'deep/near.ts', 'ten extends are read');
    assert.equal(f.to('near', 'deep/main.ts'), null, 'the eleventh is not (its baseUrl would resolve this)');
    assert.equal(f.to('big', 'big/main.js'), null);
    assert.equal(f.to('a', 'main.js'), null);
    assert.equal(f.to('k499/m', 'many/main.js'), 'many/src/m.js');
    assert.equal(f.to('k500/m', 'many/main.js'), null);
    for (const spec of ['out/passwd', 'long/x', 'chained/x', 'loop/x']) assert.equal(f.to(spec, 'evil/main.js'), null, spec);
    assert.equal(f.via('out/passwd', 'evil/main.js'), 'alias-to-package');
    assert.equal(f.to('twenty', 'evil/main.js'), 'evil/t15.js', '16 targets per key');
    // Six keys, the big file, the chain, the entry cap, three over-long or too-wide values, the target cap.
    assert.equal(f.index.diagnostics.skipped, hostileKeys.length + 7);
    assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  });

  it('bounds the time all regex keys of an index take', async () => {
    // 500 keys in the subset that each cost O(n²) on a long specifier.
    const mappers = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`^(.*)(.*)x${i}$`, '<rootDir>/lib/$1']));
    const started = Date.now();
    const f = await fixture({
      'package.json': json({ name: 'acme' }),
      'jest.config.js': `module.exports = { moduleNameMapper: ${json(mappers)} };\n`,
      ...sources('main.js'),
    });
    for (let i = 0; i < 1000; i++) assert.equal(f.to(`${'a'.repeat(496)}${String(i).padStart(4, '0')}`, 'main.js'), null);
    const took = Date.now() - started;
    assert.ok(took < 2000, `${took} ms`);
    assert.ok(f.index.diagnostics.skipped > 0, 'the keys past the budget are counted');
  });
});
