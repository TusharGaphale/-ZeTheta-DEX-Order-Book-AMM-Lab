// Inlines the browser-safe engine modules into web/dashboard.template.html
// -> dist/dashboard.html (one self-contained file, works offline from file://).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const modules = ['util', 'orderbook', 'amm', 'router', 'sim'];
const engine = modules
  .map((m) => {
    const src = readFileSync(`src/${m}.js`, 'utf8')
      .split('\n')
      .filter((l) => !/^import\s.+from\s+['"].+['"];?\s*$/.test(l))
      .join('\n')
      .replace(/^export\s+(?=(class|function|const|let)\b)/gm, '');
    return `// ---- ${m}.js ----\n${src}`;
  })
  .join('\n');

if (/^\s*(import|export)\s/m.test(engine)) throw new Error('module syntax left in bundle');
if (engine.includes('</script')) throw new Error('bundle contains </script');

const tpl = readFileSync('web/dashboard.template.html', 'utf8');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/dashboard.html', tpl.replace('/*__ENGINE__*/', () => engine));
console.log('Wrote dist/dashboard.html');
