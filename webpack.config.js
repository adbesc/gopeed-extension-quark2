const path = require('path');

// Gopeed 2.0 的 goja 引擎已内置 fetch/URL/TextEncoder 等 API 与 polyfill，
// 因此不再需要 gopeed-polyfill-webpack-plugin 与 core-js 注入。
module.exports = {
  entry: './src/index.js',
  output: {
    filename: 'index.js',
    path: path.resolve(__dirname, 'dist'),
  },
  target: 'web',
  module: {
    rules: [
      {
        test: /\.js$/,
        exclude: /node_modules/,
        use: {
          loader: 'babel-loader',
          options: {
            presets: [
              ['@babel/preset-env', {
                targets: { esmodules: true },
                modules: false,
                useBuiltIns: false
              }]
            ]
          }
        }
      }
    ]
  },
  resolve: { extensions: ['.js'] }
};
