const path = require('path');
const webpack = require('webpack');
const TerserPlugin = require('terser-webpack-plugin');

const distPath = path.resolve(__dirname, 'dist');

// Plugins shared by both the browser and Node worker bundles.
const sharedPlugins = () => [
  new webpack.IgnorePlugin({
    resourceRegExp: /^\.\/wordlists\/(?!english)/,
  }),
  new webpack.IgnorePlugin({
    resourceRegExp: /bip39\/src$/,
  }),
];

// octez.js-sapling reads local parameter files through a computed require(), which
// webpack reports as "Critical dependency: the request of a dependency is an
// expression". The SDK never takes that path: saplingCore reads the files itself and
// hands them over as object URLs (see asLoadableSource). Scoped to that one module so
// the same warning from anywhere else still shows.
const ignoreWarnings = [
  {
    module: /@tezos-x[\\/]octez\.js-sapling[\\/]/,
    message:
      /Critical dependency: the request of a dependency is an expression/,
  },
];

const minimizer = () => [
  new TerserPlugin({
    terserOptions: {
      format: {
        comments: false,
      },
    },
    extractComments: false,
  }),
];

// Browser Web Worker bundle (target: web). Loaded via
// `new URL('./saplingWorker.js', import.meta.url)` in the browser.
const webConfig = {
  name: 'web',
  mode: 'production',
  entry: './dist/worker.js',
  output: {
    filename: 'saplingWorker.js',
    path: distPath,
  },
  optimization: {
    minimize: true,
    minimizer: minimizer(),
  },
  // The worker inlines the wasm prover (about 2.7 MiB) and loads off the main thread,
  // so webpack's default 244 KiB page budget does not apply. Keep a budget that still
  // flags real growth.
  performance: {
    maxAssetSize: 4 * 1024 * 1024,
    maxEntrypointSize: 4 * 1024 * 1024,
  },
  ignoreWarnings,
  plugins: [
    // Browser needs the Buffer / process polyfills.
    new webpack.ProvidePlugin({
      Buffer: ['buffer', 'Buffer'],
      process: 'process/browser',
    }),
    ...sharedPlugins(),
  ],
};

// Node worker_threads bundle (target: node). Emitted as `.cjs` so Node
// evaluates it as CommonJS even though package.json sets "type":"module" —
// otherwise the worker's `eval('require')` throws "require is not defined in
// ES module scope" and the worker crashes on load. Loaded by index.ts in Node
// via `new Worker(path.join(currentDir, 'saplingWorker.cjs'))`.
const nodeConfig = {
  name: 'node',
  mode: 'production',
  target: 'node',
  entry: './dist/worker.js',
  output: {
    filename: 'saplingWorker.cjs',
    path: distPath,
  },
  // Use the real Node __filename/__dirname so getDefaultParamsUrls() resolves
  // the sapling .params files next to the bundle in dist/.
  node: {
    __filename: false,
    __dirname: false,
  },
  // Load the wasm prover from node_modules instead of inlining it: its Node glue
  // reaches `crypto` through a computed require(), which a bundle cannot resolve
  // ("Cannot find module 'crypto'" on the first random draw). It is a dependency of
  // this package, so it is always installed next to the bundle.
  //
  // bufferutil / utf-8-validate are optional native add-ons of `ws`, which webpack
  // meets while following viem's WebSocket transport (octez.js-utils imports a few viem
  // helpers). None of that code survives tree-shaking, and `ws` falls back to plain JS
  // when they are missing, so leave them as runtime lookups instead of "Module not
  // found" warnings.
  externals: {
    '@tezos-x/sapling-wasm': 'commonjs @tezos-x/sapling-wasm',
    bufferutil: 'commonjs bufferutil',
    'utf-8-validate': 'commonjs utf-8-validate',
  },
  ignoreWarnings,
  optimization: {
    minimize: true,
    minimizer: minimizer(),
  },
  // No Buffer/process ProvidePlugin: Node has them as globals natively.
  plugins: sharedPlugins(),
};

module.exports = [webConfig, nodeConfig];
