import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const options = {
  entryPoints: ['ui-src/main.jsx'],
  bundle: true,
  format: 'iife',
  target: ['chrome108', 'edge108', 'safari16'],
  outfile: 'ui/app.js',
  jsx: 'automatic',
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  define: {
    'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production')
  },
  loader: {
    '.jsx': 'jsx',
    '.js': 'jsx',
    '.css': 'css'
  }
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('Watching ui-src/ -> ui/app.js & ui/app.css');
} else {
  await esbuild.build(options);
  console.log('Built ui/app.js & ui/app.css');
}
